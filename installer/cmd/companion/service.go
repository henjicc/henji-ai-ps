package main

import (
	"context"
	"errors"
	"fmt"
	"image"
	"image/color"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/egoist/mygo"
	"golang.org/x/image/draw"

	"github.com/henjicc/henji-ai-ps/installer/internal/follow"
	"github.com/henjicc/henji-ai-ps/installer/internal/psbridge"
)

const (
	refreshDelay  = 120 * time.Millisecond
	refreshLimit  = 5 * time.Second
	actionLimit   = 60 * time.Second
	reconnectWait = time.Second
)

// Status is what the page shows about Photoshop.
type Status struct {
	Connected      bool               `json:"connected"`
	Version        string             `json:"version"`
	BridgeVersion  string             `json:"bridgeVersion,omitempty"`
	BridgeOutdated bool               `json:"bridgeOutdated,omitempty"`
	Error          string             `json:"error,omitempty"`
	Document       *psbridge.Document `json:"document"`
}

// CaptureView is a captured area as shown on the page.
type CaptureView struct {
	*psbridge.Capture
	File         string `json:"file"`
	Milliseconds int64  `json:"milliseconds"`
}

// StatusChanged is sent whenever the document, the selection or the connection changes.
var StatusChanged = mygo.NewEvent[Status]("status")

var errOffline = errors.New("未连接 Photoshop")

// Companion is the service the page calls.
type Companion struct {
	work string

	mu     sync.Mutex
	host   *psbridge.Host
	status Status
	last   *CaptureView
	count  int
}

func (c *Companion) run(follower *follow.Follower, open func()) {
	dir, err := psbridge.SocketDir()
	if err != nil {
		return
	}
	for {
		client, err := psbridge.Discover(dir)
		if err != nil {
			var ve *psbridge.BridgeVersionError
			if errors.As(err, &ve) {
				c.publish(Status{
					BridgeVersion:  ve.FoundVersion,
					BridgeOutdated: !ve.TooNew,
					Error:          ve.Error(),
				})
			} else {
				c.publish(Status{})
			}
			time.Sleep(reconnectWait)
			continue
		}
		ctx, cancel := context.WithTimeout(context.Background(), actionLimit)
		host, err := psbridge.NewHost(ctx, client)
		cancel()
		if err != nil {
			client.Close()
			time.Sleep(reconnectWait)
			continue
		}
		c.mu.Lock()
		c.host = host
		c.mu.Unlock()
		follower.SetTarget(client.PID)
		c.watch(host, open)
		follower.SetTarget(0)
		c.mu.Lock()
		c.host = nil
		c.mu.Unlock()
		c.publish(Status{})
		time.Sleep(reconnectWait) // Photoshop may be quitting, or another client took over
	}
}

// watch refreshes the status once Photoshop's events settle, until the connection ends.
func (c *Companion) watch(host *psbridge.Host, open func()) {
	timer := time.NewTimer(0)
	defer timer.Stop()
	for {
		select {
		case <-host.Done():
			return
		case name := <-host.Events:
			if name == "henjiOpen" {
				open()
				continue
			}
			timer.Reset(refreshDelay)
		case <-timer.C:
			c.refresh(host)
		}
	}
}

func (c *Companion) refresh(host *psbridge.Host) {
	ctx, cancel := context.WithTimeout(context.Background(), refreshLimit)
	defer cancel()
	s, err := host.State(ctx)
	if err != nil {
		return // closing a dialog raises another event, which refreshes again
	}
	c.publish(Status{Connected: true, Version: s.Version, BridgeVersion: host.BridgeVersion, Document: s.Document})
}

func (c *Companion) publish(s Status) {
	c.mu.Lock()
	c.status = s
	c.mu.Unlock()
	_ = StatusChanged.Broadcast(s)
}

// Status returns the latest known state.
func (c *Companion) Status() Status {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.status
}

// Capture reads the selection, or the whole canvas without one.
func (c *Companion) Capture(ctx context.Context) (*CaptureView, error) {
	host, err := c.online()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, actionLimit)
	defer cancel()
	start := time.Now()
	got, err := host.Capture(ctx)
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	c.count++
	view := &CaptureView{Capture: got, File: fmt.Sprintf("capture-%d.png", c.count)}
	previous := c.last
	c.mu.Unlock()
	if err := psbridge.WritePNG(filepath.Join(c.work, view.File), preview(got.Image)); err != nil {
		return nil, err
	}
	view.Milliseconds = time.Since(start).Milliseconds()
	c.mu.Lock()
	c.last = view
	c.mu.Unlock()
	if previous != nil {
		_ = os.Remove(filepath.Join(c.work, previous.File))
	}
	c.refresh(host)
	return view, nil
}

// PlaceResult is where the test image ended up.
type PlaceResult struct {
	psbridge.Placement
	Milliseconds int64 `json:"milliseconds"`
}

// PlaceInverted puts the last capture back with inverted colors: a stand-in for a generated
// image that makes position, mask and bit depth easy to check by eye.
func (c *Companion) PlaceInverted(ctx context.Context) (*PlaceResult, error) {
	host, err := c.online()
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	last := c.last
	c.mu.Unlock()
	if last == nil {
		return nil, errors.New("请先采集")
	}
	ctx, cancel := context.WithTimeout(ctx, actionLimit)
	defer cancel()
	result := invert(last.Image)
	start := time.Now()
	p, err := host.Place(ctx, last.Capture, result, "痕迹 AI")
	if err != nil {
		return nil, err
	}
	view := &PlaceResult{Placement: p, Milliseconds: time.Since(start).Milliseconds()}
	c.refresh(host)
	return view, nil
}

func (c *Companion) online() (*psbridge.Host, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.host == nil {
		return nil, errOffline
	}
	return c.host, nil
}

// preview shrinks img to what the window can show.
func preview(img image.Image) image.Image {
	const limit = 960
	b := img.Bounds()
	scale := min(1, limit/float64(max(b.Dx(), b.Dy())))
	dst := image.NewNRGBA(image.Rect(0, 0, max(1, int(float64(b.Dx())*scale)), max(1, int(float64(b.Dy())*scale))))
	draw.ApproxBiLinear.Scale(dst, dst.Rect, img, b, draw.Src, nil)
	return dst
}

func invert(src image.Image) image.Image {
	b := src.Bounds()
	dst := image.NewNRGBA64(b)
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			p := color.NRGBA64Model.Convert(src.At(x, y)).(color.NRGBA64)
			dst.SetNRGBA64(x, y, color.NRGBA64{R: ^p.R, G: ^p.G, B: ^p.B, A: p.A})
		}
	}
	return dst
}
