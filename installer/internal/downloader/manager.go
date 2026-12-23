package downloader

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/henjicc/henji-ai-ps/installer/internal/manifest"
)

type EnqueueOutcome int

const (
	EnqueueAdded EnqueueOutcome = iota
	EnqueueResumed
	EnqueueAlreadyActive
)

type TaskSpec struct {
	ID           string
	ModelID      string
	ModelSpec    manifest.ModelSpec
	Filename     string
	Subdir       string
	DestPath     string
	Sources      []manifest.ResolvedMirrorURL
	ExpectedSize int64
	ExpectedSHA  string
}

type TaskSnapshot struct {
	ID           string
	ModelID      string
	ModelSpec    manifest.ModelSpec
	Filename     string
	Subdir       string
	DestPath     string
	SizeBytes    int64
	BytesDone    int64
	TotalBytes   int64
	SpeedBps     float64
	ActiveMirror string
	Status       Status
	Error        string
}

type ManagerOptions struct {
	MaxConcurrent int
	Client        *http.Client
	DownloadFunc  func(ctx context.Context, req Request) error
	OnChange      func([]TaskSnapshot)
	OnComplete    func(TaskSnapshot)
}

type cancelReason int

const (
	reasonNone cancelReason = iota
	reasonPause
	reasonCancel
)

type managedTask struct {
	snap         TaskSnapshot
	normDest     string
	sources      []manifest.ResolvedMirrorURL
	expectedSHA  string
	runGen       uint64
	cancelFn     context.CancelFunc
	cancelReason cancelReason
	removed      bool
	doneCh       chan struct{}
}

// Manager coordinates queued, downloading, paused, failed, and canceled model transfers
// with single-destination deduplication, generation-guarded progress updates, and safe `.part` cleanup.
type Manager struct {
	mu            sync.Mutex
	maxConcurrent int
	client        *http.Client
	downloadFn    func(ctx context.Context, req Request) error
	onChange      func([]TaskSnapshot)
	onComplete    func(TaskSnapshot)

	tasks         []*managedTask
	activeCount   int
	nextGen       uint64
	nextID        uint64
	closingByDest map[string]chan struct{}
	idleCh        chan struct{}
	idleClosed    bool
}

func NewManager(opts ManagerOptions) *Manager {
	maxConc := opts.MaxConcurrent
	if maxConc <= 0 {
		maxConc = 1
	}
	idle := make(chan struct{})
	close(idle)
	return &Manager{
		maxConcurrent: maxConc,
		client:        opts.Client,
		downloadFn:    opts.DownloadFunc,
		onChange:      opts.OnChange,
		onComplete:    opts.OnComplete,
		closingByDest: make(map[string]chan struct{}),
		idleCh:        idle,
		idleClosed:    true,
	}
}

func (m *Manager) SetCallbacks(onChange func([]TaskSnapshot), onComplete func(TaskSnapshot)) {
	m.mu.Lock()
	m.onChange = onChange
	m.onComplete = onComplete
	m.mu.Unlock()
}

func (m *Manager) SetDownloadFunc(fn func(ctx context.Context, req Request) error) {
	m.mu.Lock()
	m.downloadFn = fn
	m.mu.Unlock()
}

func normalizeDestPath(p string) string {
	cleaned := filepath.Clean(strings.TrimSpace(p))
	return strings.ToLower(cleaned)
}

func (m *Manager) Snapshot() []TaskSnapshot {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.snapshotLocked()
}

func (m *Manager) snapshotLocked() []TaskSnapshot {
	if len(m.tasks) == 0 {
		return nil
	}
	out := make([]TaskSnapshot, len(m.tasks))
	for i, t := range m.tasks {
		out[i] = t.snap
	}
	return out
}

func (m *Manager) Enqueue(spec TaskSpec) (TaskSnapshot, EnqueueOutcome) {
	normDest := normalizeDestPath(spec.DestPath)
	sourcesCopy := append([]manifest.ResolvedMirrorURL(nil), spec.Sources...)
	activeMirror := ""
	if len(sourcesCopy) > 0 {
		activeMirror = sourcesCopy[0].Provider
	}

	m.mu.Lock()
	for i, existing := range m.tasks {
		if existing.normDest != normDest {
			continue
		}
		switch existing.snap.Status {
		case StatusQueued, StatusDownloading, StatusVerifying:
			snap := existing.snap
			m.mu.Unlock()
			return snap, EnqueueAlreadyActive
		case StatusPaused, StatusFailed:
			if len(sourcesCopy) > 0 {
				existing.sources = sourcesCopy
				existing.snap.ActiveMirror = activeMirror
			}
			existing.snap.Status = StatusQueued
			existing.snap.Error = ""
			existing.snap.SpeedBps = 0
			existing.cancelReason = reasonNone
			syncPartBytesLocked(existing)
			m.dispatchLocked()
			snap := existing.snap
			snaps := m.snapshotLocked()
			cb := m.onChange
			m.mu.Unlock()
			if cb != nil {
				cb(snaps)
			}
			return snap, EnqueueResumed
		case StatusDone:
			// Remove stale completed entry so a re-requested download starts cleanly.
			m.tasks = append(m.tasks[:i], m.tasks[i+1:]...)
		}
		break
	}

	id := strings.TrimSpace(spec.ID)
	if id == "" {
		m.nextID++
		id = fmt.Sprintf("dl-%d-%d-%s", time.Now().UnixNano(), m.nextID, spec.ModelID)
	}
	expectedSize := spec.ExpectedSize
	if expectedSize <= 0 {
		expectedSize = spec.ModelSpec.SizeBytes
	}
	task := &managedTask{
		snap: TaskSnapshot{
			ID:           id,
			ModelID:      spec.ModelID,
			ModelSpec:    spec.ModelSpec,
			Filename:     spec.Filename,
			Subdir:       spec.Subdir,
			DestPath:     spec.DestPath,
			SizeBytes:    expectedSize,
			TotalBytes:   expectedSize,
			ActiveMirror: activeMirror,
			Status:       StatusQueued,
		},
		normDest:    normDest,
		sources:     sourcesCopy,
		expectedSHA: spec.ExpectedSHA,
	}
	syncPartBytesLocked(task)
	m.tasks = append(m.tasks, task)
	m.dispatchLocked()
	snap := task.snap
	snaps := m.snapshotLocked()
	cb := m.onChange
	m.mu.Unlock()

	if cb != nil {
		cb(snaps)
	}
	return snap, EnqueueAdded
}

func (m *Manager) Pause(id string) bool {
	m.mu.Lock()
	task := m.findByIDLocked(id)
	if task == nil {
		m.mu.Unlock()
		return false
	}
	switch task.snap.Status {
	case StatusDownloading, StatusVerifying:
		task.snap.Status = StatusPaused
		task.snap.SpeedBps = 0
		task.snap.Error = ""
		task.cancelReason = reasonPause
		task.runGen = 0
		cancelFn := task.cancelFn
		task.cancelFn = nil
		if task.doneCh != nil {
			m.closingByDest[task.normDest] = task.doneCh
		}
		snaps := m.snapshotLocked()
		cb := m.onChange
		m.mu.Unlock()

		if cancelFn != nil {
			cancelFn()
		}
		if cb != nil {
			cb(snaps)
		}
		return true

	case StatusQueued:
		task.snap.Status = StatusPaused
		task.snap.SpeedBps = 0
		task.snap.Error = ""
		task.cancelReason = reasonPause
		snaps := m.snapshotLocked()
		cb := m.onChange
		m.mu.Unlock()

		if cb != nil {
			cb(snaps)
		}
		return true

	default:
		m.mu.Unlock()
		return false
	}
}

func (m *Manager) Resume(id string, sources []manifest.ResolvedMirrorURL) (TaskSnapshot, bool) {
	sourcesCopy := append([]manifest.ResolvedMirrorURL(nil), sources...)

	m.mu.Lock()
	task := m.findByIDLocked(id)
	if task == nil || (task.snap.Status != StatusPaused && task.snap.Status != StatusFailed) {
		m.mu.Unlock()
		return TaskSnapshot{}, false
	}
	// Never allow two active tasks to race on the same destination file.
	for _, other := range m.tasks {
		if other == task {
			continue
		}
		if other.normDest == task.normDest &&
			(other.snap.Status == StatusQueued || other.snap.Status == StatusDownloading || other.snap.Status == StatusVerifying) {
			m.mu.Unlock()
			return TaskSnapshot{}, false
		}
	}
	if len(sourcesCopy) > 0 {
		task.sources = sourcesCopy
		task.snap.ActiveMirror = sourcesCopy[0].Provider
	}
	task.snap.Status = StatusQueued
	task.snap.Error = ""
	task.snap.SpeedBps = 0
	task.cancelReason = reasonNone
	syncPartBytesLocked(task)
	m.dispatchLocked()
	snap := task.snap
	snaps := m.snapshotLocked()
	cb := m.onChange
	m.mu.Unlock()

	if cb != nil {
		cb(snaps)
	}
	return snap, true
}

// Cancel aborts any incomplete task (Queued, Downloading, Verifying, Paused, or Failed),
// removes it from the queue immediately, and deletes its incomplete `.part` file once no
// worker holds an open file handle. Completed tasks are untouched.
func (m *Manager) Cancel(id string) bool {
	m.mu.Lock()
	idx := -1
	for i, t := range m.tasks {
		if t.snap.ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		m.mu.Unlock()
		return false
	}
	task := m.tasks[idx]
	if task.snap.Status == StatusDone {
		m.mu.Unlock()
		return false
	}

	m.tasks = append(m.tasks[:idx], m.tasks[idx+1:]...)
	task.removed = true
	task.cancelReason = reasonCancel
	task.runGen = 0
	cancelFn := task.cancelFn
	task.cancelFn = nil
	hasWorker := task.doneCh != nil
	if hasWorker {
		m.closingByDest[task.normDest] = task.doneCh
	}
	prevClosing := m.closingByDest[task.normDest]
	partPath := task.snap.DestPath + ".part"
	snaps := m.snapshotLocked()
	cb := m.onChange
	m.mu.Unlock()

	if cancelFn != nil {
		cancelFn()
	}
	if cb != nil {
		cb(snaps)
	}

	if !hasWorker {
		removePartFile(partPath)
		// If a previous pause worker is still flushing and closing its handle on Windows,
		// remove the `.part` file again immediately after that handle closes.
		if prevClosing != nil {
			go func(ch chan struct{}, path string) {
				<-ch
				removePartFile(path)
			}(prevClosing, partPath)
		}
	}
	return true
}

// ClearCompleted drops finished tasks from the list. The downloaded files stay on disk.
func (m *Manager) ClearCompleted() int {
	m.mu.Lock()
	kept := make([]*managedTask, 0, len(m.tasks))
	for _, t := range m.tasks {
		if t.snap.Status != StatusDone {
			kept = append(kept, t)
		}
	}
	cleared := len(m.tasks) - len(kept)
	m.tasks = kept
	snaps := m.snapshotLocked()
	cb := m.onChange
	m.mu.Unlock()

	if cleared > 0 && cb != nil {
		cb(snaps)
	}
	return cleared
}

// PauseAll pauses every queued or active download without deleting `.part` files.
func (m *Manager) PauseAll() int {
	m.mu.Lock()
	var cancels []context.CancelFunc
	paused := 0
	for _, task := range m.tasks {
		switch task.snap.Status {
		case StatusDownloading, StatusVerifying:
			task.snap.Status = StatusPaused
			task.snap.SpeedBps = 0
			task.snap.Error = ""
			task.cancelReason = reasonPause
			task.runGen = 0
			if task.cancelFn != nil {
				cancels = append(cancels, task.cancelFn)
				task.cancelFn = nil
			}
			if task.doneCh != nil {
				m.closingByDest[task.normDest] = task.doneCh
			}
			paused++
		case StatusQueued:
			task.snap.Status = StatusPaused
			task.snap.SpeedBps = 0
			task.snap.Error = ""
			task.cancelReason = reasonPause
			paused++
		}
	}
	snaps := m.snapshotLocked()
	cb := m.onChange
	m.mu.Unlock()

	for _, fn := range cancels {
		fn()
	}
	if paused > 0 && cb != nil {
		cb(snaps)
	}
	return paused
}

// PauseAllAndWait pauses all active/queued downloads and waits up to timeout for running
// workers to flush and close their `.part` handles cleanly.
func (m *Manager) PauseAllAndWait(timeout time.Duration) int {
	n := m.PauseAll()
	if n > 0 {
		m.WaitIdle(timeout)
	}
	return n
}

// WaitIdle waits until all running download workers have exited or timeout expires.
func (m *Manager) WaitIdle(timeout time.Duration) bool {
	m.mu.Lock()
	ch := m.idleCh
	m.mu.Unlock()
	if timeout <= 0 {
		<-ch
		return true
	}
	select {
	case <-ch:
		return true
	case <-time.After(timeout):
		return false
	}
}

func (m *Manager) findByIDLocked(id string) *managedTask {
	for _, t := range m.tasks {
		if t.snap.ID == id {
			return t
		}
	}
	return nil
}

func (m *Manager) dispatchLocked() {
	for m.activeCount < m.maxConcurrent {
		var next *managedTask
		for _, t := range m.tasks {
			if t.snap.Status == StatusQueued {
				next = t
				break
			}
		}
		if next == nil {
			return
		}
		m.startTaskLocked(next)
	}
}

func (m *Manager) startTaskLocked(task *managedTask) {
	// Only allocate a fresh idleCh when previously idle; otherwise preserve the active
	// channel across queued worker handoffs so existing WaitIdle callers are not orphaned.
	if m.idleClosed {
		m.idleCh = make(chan struct{})
		m.idleClosed = false
	}
	m.activeCount++
	m.nextGen++
	gen := m.nextGen

	ctx, cancel := context.WithCancel(context.Background())
	doneCh := make(chan struct{})
	prevClosing := m.closingByDest[task.normDest]

	task.runGen = gen
	task.cancelFn = cancel
	task.cancelReason = reasonNone
	task.doneCh = doneCh
	task.snap.Status = StatusDownloading
	task.snap.Error = ""
	task.snap.SpeedBps = 0
	if len(task.sources) > 0 && task.snap.ActiveMirror == "" {
		task.snap.ActiveMirror = task.sources[0].Provider
	}

	req := Request{
		Sources:      append([]manifest.ResolvedMirrorURL(nil), task.sources...),
		DestPath:     task.snap.DestPath,
		ExpectedSize: task.snap.SizeBytes,
		ExpectedSHA:  task.expectedSHA,
		Client:       m.client,
	}
	dlFn := m.downloadFn
	if dlFn == nil {
		dlFn = DownloadWithFallback
	}

	go m.runWorker(task, gen, ctx, cancel, doneCh, prevClosing, req, dlFn)
}

func (m *Manager) runWorker(
	task *managedTask,
	gen uint64,
	ctx context.Context,
	cancel context.CancelFunc,
	doneCh chan struct{},
	prevClosing chan struct{},
	req Request,
	dlFn func(ctx context.Context, req Request) error,
) {
	defer cancel()

	// Wait for any previous worker on the exact same DestPath to release its `.part` file handle
	// before opening or resuming the file (critical on Windows).
	if prevClosing != nil {
		select {
		case <-prevClosing:
		case <-ctx.Done():
		}
	}

	var err error
	if ctx.Err() != nil {
		err = ctx.Err()
	} else {
		req.OnProgress = func(p Progress) {
			m.handleProgress(task, gen, p)
		}
		err = dlFn(ctx, req)
	}

	// Check if this task was canceled; if so, remove `.part` right now after dlFn has
	// flushed and closed its file handle, BEFORE releasing `doneCh` to any subsequent worker.
	m.mu.Lock()
	shouldDeletePart := task.removed || task.cancelReason == reasonCancel
	partPath := task.snap.DestPath + ".part"
	m.mu.Unlock()
	if shouldDeletePart {
		removePartFile(partPath)
	}

	var (
		snaps         []TaskSnapshot
		changeCb      func([]TaskSnapshot)
		completeCb    func(TaskSnapshot)
		completedSnap TaskSnapshot
		notifyChange  bool
		notifyDone    bool
	)

	m.mu.Lock()
	// Re-check removal in case Cancel raced right between our first check and acquiring mu.
	if !shouldDeletePart && (task.removed || task.cancelReason == reasonCancel) {
		shouldDeletePart = true
	}

	if task.doneCh == doneCh {
		task.doneCh = nil
	}
	if curClosing, ok := m.closingByDest[task.normDest]; ok && curClosing == doneCh {
		delete(m.closingByDest, task.normDest)
	}

	if shouldDeletePart {
		// Task was already removed by Cancel(); never re-add or mark Failed.
	} else if task.runGen != gen {
		// Task was paused or taken over by a newer worker generation.
		// If it is still paused and idle, sync BytesDone with the flushed `.part` size.
		if !task.removed && task.runGen == 0 && task.snap.Status == StatusPaused {
			if syncPartBytesLocked(task) {
				notifyChange = true
			}
		}
	} else if err == nil {
		task.runGen = 0
		task.cancelFn = nil
		task.snap.Status = StatusDone
		task.snap.SpeedBps = 0
		task.snap.Error = ""
		if st, serr := os.Stat(task.snap.DestPath); serr == nil && !st.IsDir() {
			task.snap.BytesDone = st.Size()
			task.snap.TotalBytes = st.Size()
		} else if task.snap.TotalBytes > 0 {
			task.snap.BytesDone = task.snap.TotalBytes
		}
		completedSnap = task.snap
		notifyChange = true
		notifyDone = true
	} else if task.cancelReason == reasonPause {
		task.runGen = 0
		task.cancelFn = nil
		task.snap.Status = StatusPaused
		task.snap.SpeedBps = 0
		task.snap.Error = ""
		syncPartBytesLocked(task)
		notifyChange = true
	} else {
		task.runGen = 0
		task.cancelFn = nil
		task.snap.Status = StatusFailed
		task.snap.SpeedBps = 0
		task.snap.Error = err.Error()
		notifyChange = true
	}

	m.activeCount--
	prevActive := m.activeCount
	m.dispatchLocked()
	if m.activeCount != prevActive {
		notifyChange = true
	}
	if m.activeCount == 0 && !m.idleClosed {
		close(m.idleCh)
		m.idleClosed = true
	}
	if notifyChange {
		snaps = m.snapshotLocked()
		changeCb = m.onChange
	}
	if notifyDone {
		completeCb = m.onComplete
	}
	m.mu.Unlock()

	if shouldDeletePart {
		removePartFile(partPath)
	}
	close(doneCh)

	if notifyChange && changeCb != nil {
		changeCb(snaps)
	}
	if notifyDone && completeCb != nil {
		completeCb(completedSnap)
	}
}

func (m *Manager) handleProgress(task *managedTask, gen uint64, p Progress) {
	m.mu.Lock()
	if task.removed || task.runGen != gen || task.cancelReason != reasonNone {
		m.mu.Unlock()
		return
	}
	if task.snap.Status != StatusDownloading && task.snap.Status != StatusVerifying {
		m.mu.Unlock()
		return
	}
	task.snap.BytesDone = p.BytesDone
	if p.TotalBytes > 0 {
		task.snap.TotalBytes = p.TotalBytes
	}
	task.snap.SpeedBps = p.SpeedBps
	if p.ActiveMirror != "" {
		task.snap.ActiveMirror = p.ActiveMirror
	}
	if p.Status == StatusDownloading || p.Status == StatusVerifying {
		task.snap.Status = p.Status
	}
	snaps := m.snapshotLocked()
	cb := m.onChange
	m.mu.Unlock()

	if cb != nil {
		cb(snaps)
	}
}

func syncPartBytesLocked(task *managedTask) bool {
	st, err := os.Stat(task.snap.DestPath + ".part")
	if err != nil || st.IsDir() {
		return false
	}
	if st.Size() != task.snap.BytesDone {
		task.snap.BytesDone = st.Size()
		return true
	}
	return false
}

func removePartFile(partPath string) {
	for i := 0; i < 4; i++ {
		err := os.Remove(partPath)
		if err == nil || os.IsNotExist(err) {
			return
		}
		time.Sleep(time.Duration(10*(i+1)) * time.Millisecond)
	}
}
