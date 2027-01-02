// Package psbridge talks to the Photoshop bridge plugin (henji-ps-bridge) over a local socket.
// The frame format is documented in https://github.com/henjicc/henji-ps-bridge.
package psbridge

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	frameEval    = 1
	frameResult  = 2
	frameError   = 3
	frameBusy    = 4
	frameEvent   = 5
	frameHello   = 6
	framePixels  = 7
	frameControl = 8

	frameHeader    = 5
	maxFrame       = 1 << 30
	busyRetryDelay = 200 * time.Millisecond
)

var (
	protocolVersion  = pinnedManifest.Protocol
	minBridgeVersion = pinnedManifest.MinVersion

	// ErrBusy means Photoshop kept showing a dialog or running another script until the deadline.
	ErrBusy   = errors.New("Photoshop 正忙，请先关闭其中的对话框")
	ErrClosed = errors.New("与 Photoshop 的连接已断开")
)

// BridgeVersionError reports that a running Photoshop bridge has an incompatible protocol or outdated version.
type BridgeVersionError struct {
	FoundVersion     string
	MinVersion       string
	FoundProtocol    int
	ExpectedProtocol int
	TooNew           bool
}

func (e *BridgeVersionError) Error() string {
	if e.TooNew {
		return fmt.Sprintf("Photoshop 桥插件协议版本较新（v%d），请更新痕迹 AI 悬浮窗", e.FoundProtocol)
	}
	if e.FoundProtocol != e.ExpectedProtocol {
		return fmt.Sprintf("Photoshop 桥插件协议过旧（当前 v%d，需要 v%d），请更新桥插件", e.FoundProtocol, e.ExpectedProtocol)
	}
	if strings.TrimSpace(e.FoundVersion) == "" {
		return fmt.Sprintf("Photoshop 桥插件版本过旧（未上报版本号，需要 v%s 及以上），请更新桥插件", e.MinVersion)
	}
	return fmt.Sprintf("Photoshop 桥插件版本过旧（当前 v%s，需要 v%s 及以上），请更新桥插件", e.FoundVersion, e.MinVersion)
}

// ScriptError is an error thrown by a script inside Photoshop.
type ScriptError struct {
	Message string
	Call    string
	Op      string
	Step    string
	Line    int
}

func (e *ScriptError) Error() string { return e.Message }

type reply struct {
	kind    byte
	payload string
	pixels  []byte
}

// Client is one connection to one Photoshop process.
type Client struct {
	PID           int
	BridgeVersion string
	Events        <-chan string

	conn    net.Conn
	events  chan string
	done    chan struct{}
	writeMu sync.Mutex
	mu      sync.Mutex
	nextID  uint32
	pending map[uint32]chan reply
	pixels  map[uint32][]byte // arrived, waiting for the result frame
}

// SocketDir is where every running Photoshop bridge puts its socket.
func SocketDir() (string, error) {
	base, err := os.UserCacheDir() // %LOCALAPPDATA% on Windows
	if err != nil {
		return "", err
	}
	return filepath.Join(base, "HenjiAI", "ps-bridge"), nil
}

// Discover connects to the most recently started Photoshop that has a compatible bridge loaded.
// If only an incompatible or outdated bridge is running, Discover returns *BridgeVersionError.
func Discover(dir string) (*Client, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	var best string
	var bestTime time.Time
	var client *Client
	var versionErr *BridgeVersionError
	var versionErrTime time.Time
	for _, e := range entries {
		if !strings.HasSuffix(e.Name(), ".sock") {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		if best != "" && !info.ModTime().After(bestTime) {
			continue
		}
		c, err := Dial(filepath.Join(dir, e.Name()))
		if err != nil {
			var ve *BridgeVersionError
			if errors.As(err, &ve) && (versionErr == nil || info.ModTime().After(versionErrTime)) {
				versionErr, versionErrTime = ve, info.ModTime()
			}
			continue // stale socket or incompatible bridge
		}
		if client != nil {
			client.Close()
		}
		client, best, bestTime = c, e.Name(), info.ModTime()
	}
	if client != nil {
		return client, nil
	}
	if versionErr != nil {
		return nil, versionErr
	}
	return nil, os.ErrNotExist
}

// Dial connects to one bridge socket and checks its protocol and bridge version.
func Dial(path string) (*Client, error) {
	conn, err := net.DialTimeout("unix", path, time.Second)
	if err != nil {
		return nil, err
	}
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	kind, _, payload, err := readFrame(conn)
	if err == nil && kind != frameHello {
		err = fmt.Errorf("unexpected first frame %d", kind)
	}
	var hello struct {
		Protocol int    `json:"protocol"`
		Version  string `json:"version"`
		PID      int    `json:"pid"`
	}
	if err == nil {
		err = json.Unmarshal(payload, &hello)
	}
	if err == nil {
		err = checkHelloVersion(hello.Protocol, hello.Version)
	}
	if err != nil {
		conn.Close()
		return nil, err
	}
	_ = conn.SetReadDeadline(time.Time{})
	events := make(chan string, 256)
	c := &Client{
		PID: hello.PID, BridgeVersion: hello.Version, Events: events, conn: conn, events: events,
		done: make(chan struct{}), pending: map[uint32]chan reply{}, pixels: map[uint32][]byte{},
	}
	go c.readLoop()
	return c, nil
}

func checkHelloVersion(proto int, version string) error {
	if proto != protocolVersion {
		return &BridgeVersionError{
			FoundVersion:     version,
			MinVersion:       minBridgeVersion,
			FoundProtocol:    proto,
			ExpectedProtocol: protocolVersion,
			TooNew:           proto > protocolVersion,
		}
	}
	cmp, err := CompareVersion(version, minBridgeVersion)
	if err != nil || cmp < 0 {
		return &BridgeVersionError{
			FoundVersion:     version,
			MinVersion:       minBridgeVersion,
			FoundProtocol:    proto,
			ExpectedProtocol: protocolVersion,
		}
	}
	return nil
}

func (c *Client) Close()                { c.conn.Close() }
func (c *Client) Done() <-chan struct{} { return c.done }

// SupportsActivationShield reports whether the connected bridge supports targeted
// Photoshop deactivation shielding (HenjiBridge >= 0.5.0).
func (c *Client) SupportsActivationShield() bool {
	cmp, err := CompareVersion(c.BridgeVersion, "0.5.0")
	return err == nil && cmp >= 0
}

// SendControl sends a fire-and-forget JSON control frame to the bridge plugin.
// On bridge versions older than 0.5.0 this is a safe no-op.
func (c *Client) SendControl(payload map[string]any) error {
	if c == nil || !c.SupportsActivationShield() {
		return nil
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	c.writeMu.Lock()
	_ = c.conn.SetWriteDeadline(time.Now().Add(500 * time.Millisecond))
	err = writeFrame(c.conn, frameControl, 0, raw)
	_ = c.conn.SetWriteDeadline(time.Time{})
	c.writeMu.Unlock()
	return err
}

// RegisterCompanion tells HenjiBridge.8li our process/thread/HWND so clicking inputs in the
// companion window keeps Photoshop's selection marching ants visible and animating.
func (c *Client) RegisterCompanion(pid, tid uint32, hwnd uintptr) error {
	return c.SendControl(map[string]any{
		"cmd":  "registerCompanion",
		"pid":  pid,
		"tid":  tid,
		"hwnd": uint64(hwnd),
	})
}

// ArmActivationShield briefly arms the bridge deactivation shield right before the companion
// takes foreground activation for text input / IME typing.
func (c *Client) ArmActivationShield() error {
	return c.SendControl(map[string]any{"cmd": "armShield"})
}

// ReleaseActivationShield notifies the bridge that foreground moved to a third-party app so
// Photoshop receives its deferred deactivation cleanly.
func (c *Client) ReleaseActivationShield(fgTid uint32) error {
	return c.SendControl(map[string]any{
		"cmd":   "releaseShield",
		"fgTid": fgTid,
	})
}

// QueryWorkspace asks the macOS bridge plugin to report Photoshop's live inner Cocoa OWL
// workspace bounds (avoiding Options Bar, Toolbar, and Layers dock) via a henjiWorkspace event.
// Safe no-op on Windows and older bridges.
func (c *Client) QueryWorkspace() error {
	return c.SendControl(map[string]any{"cmd": "queryWorkspace"})
}

// Eval runs a script on Photoshop's main thread, waiting out modal dialogs until ctx ends.
// Cancelling ctx stops the wait, not a script that already started.
func (c *Client) Eval(ctx context.Context, script string) (string, error) {
	r, err := c.eval(ctx, script)
	return r.payload, err
}

func (c *Client) eval(ctx context.Context, script string) (reply, error) {
	for {
		r, err := c.evalOnce(ctx, script)
		if err != nil {
			return reply{}, err
		}
		switch r.kind {
		case frameResult:
			return r, nil
		case frameBusy:
			select {
			case <-ctx.Done():
				return reply{}, ErrBusy
			case <-time.After(busyRetryDelay):
			}
		default:
			return reply{}, &ScriptError{Message: r.payload}
		}
	}
}

func (c *Client) evalOnce(ctx context.Context, script string) (reply, error) {
	ch := make(chan reply, 1)
	c.mu.Lock()
	c.nextID++
	id := c.nextID
	c.pending[id] = ch
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		delete(c.pending, id)
		delete(c.pixels, id)
		c.mu.Unlock()
	}()

	c.writeMu.Lock()
	deadline, hasDeadline := ctx.Deadline()
	if !hasDeadline {
		deadline = time.Now().Add(10 * time.Second)
	}
	_ = c.conn.SetWriteDeadline(deadline)
	err := writeFrame(c.conn, frameEval, id, []byte(script))
	_ = c.conn.SetWriteDeadline(time.Time{})
	c.writeMu.Unlock()
	if err != nil {
		_ = c.conn.Close()
		return reply{}, ErrClosed
	}
	select {
	case r := <-ch:
		return r, nil
	case <-c.done:
		return reply{}, ErrClosed
	case <-ctx.Done():
		return reply{}, ctx.Err()
	}
}

func (c *Client) readLoop() {
	defer close(c.done)
	defer c.conn.Close()
	for {
		kind, id, payload, err := readFrame(c.conn)
		if err != nil {
			return
		}
		if kind == frameEvent {
			select {
			case c.events <- string(payload):
			default: // events only say "refresh", so a full queue loses nothing
			}
			continue
		}
		c.mu.Lock()
		ch := c.pending[id]
		if kind == framePixels {
			if ch != nil {
				c.pixels[id] = payload
			}
			c.mu.Unlock()
			continue
		}
		pixels := c.pixels[id]
		delete(c.pending, id)
		c.mu.Unlock()
		if ch != nil {
			ch <- reply{kind, string(payload), pixels}
		}
	}
}

func readFrame(r io.Reader) (kind byte, id uint32, payload []byte, err error) {
	var size [4]byte
	if _, err = io.ReadFull(r, size[:]); err != nil {
		return
	}
	n := binary.LittleEndian.Uint32(size[:])
	if n < frameHeader || n > maxFrame {
		return 0, 0, nil, fmt.Errorf("invalid frame length %d", n)
	}
	body := make([]byte, n)
	if _, err = io.ReadFull(r, body); err != nil {
		return
	}
	return body[0], binary.LittleEndian.Uint32(body[1:5]), body[frameHeader:], nil
}

func writeFrame(w io.Writer, kind byte, id uint32, payload []byte) error {
	if len(payload)+frameHeader > maxFrame {
		return errors.New("frame too large")
	}
	buf := make([]byte, 0, 4+frameHeader+len(payload))
	buf = binary.LittleEndian.AppendUint32(buf, uint32(frameHeader+len(payload)))
	buf = append(buf, kind)
	buf = binary.LittleEndian.AppendUint32(buf, id)
	_, err := w.Write(append(buf, payload...))
	return err
}
