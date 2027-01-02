package psbridge

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"image"
	_ "image/jpeg"
	"image/png"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"

	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp"
)

// PixelBounds is a pixel rectangle matching UXP's {left, top, right, bottom}.
type PixelBounds struct {
	Left   int `json:"left"`
	Top    int `json:"top"`
	Right  int `json:"right"`
	Bottom int `json:"bottom"`
}

// CaptureRegionRequest describes an imaging.getPixels / imaging.getSelection request.
type CaptureRegionRequest struct {
	DocumentID         int          `json:"documentId"`
	DocumentWidth      int          `json:"documentWidth,omitempty"`
	DocumentHeight     int          `json:"documentHeight,omitempty"`
	LayerID            int          `json:"layerId,omitempty"`
	SourceBounds       *PixelBounds `json:"sourceBounds,omitempty"`
	TargetWidth        int          `json:"targetWidth,omitempty"`
	TargetHeight       int          `json:"targetHeight,omitempty"`
	ApplyAlpha         bool         `json:"applyAlpha"`
	SelectionOnly      bool         `json:"selectionOnly,omitempty"`
	SkipFallbackExport bool         `json:"skipFallbackExport,omitempty"`
}

// CaptureRegionResult carries normalized 8-bit chunky pixels ready for JS Imaging shims.
type CaptureRegionResult struct {
	Width        int         `json:"width"`
	Height       int         `json:"height"`
	Components   int         `json:"components"`
	SourceBounds PixelBounds `json:"sourceBounds"`
	Data         []byte      `json:"-"`
	HasSelection bool        `json:"hasSelection"`
}

// LayerThumbnailsRequest configures a single-call in-memory batch thumbnail read (bridge v0.4.0+).
type LayerThumbnailsRequest struct {
	DocumentID int `json:"documentId,omitempty"`
	MaxEdge    int `json:"maxEdge,omitempty"`
	MaxCount   int `json:"maxCount,omitempty"`
	CompEdge   int `json:"compEdge,omitempty"`
}

// LayerThumbnailItem describes either the scaled merged composite (LayerID == 0, raw RGBA base64)
// or an individual layer thumbnail (LayerID > 0, PNG data URL).
type LayerThumbnailItem struct {
	LayerID    int         `json:"layerId"`
	Width      int         `json:"width"`
	Height     int         `json:"height"`
	Bounds     PixelBounds `json:"bounds"`
	Visible    bool        `json:"visible"`
	DataURL    string      `json:"dataUrl,omitempty"`
	DataBase64 string      `json:"dataBase64,omitempty"`
	Components int         `json:"components,omitempty"`
}

// LayerThumbnailsResult carries all thumbnails decoded from a single native bridge export.
type LayerThumbnailsResult struct {
	Supported bool                 `json:"supported"`
	DocWidth  int                  `json:"docWidth"`
	DocHeight int                  `json:"docHeight"`
	Composite *LayerThumbnailItem  `json:"composite,omitempty"`
	Layers    []LayerThumbnailItem `json:"layers"`
}

// ExportLayerDataURLRequest configures fast single-layer reference image export.
type ExportLayerDataURLRequest struct {
	DocumentID int `json:"documentId"`
	LayerID    int `json:"layerId"`
	MaxEdge    int `json:"maxEdge,omitempty"`
}

// ExportArtboardDataURLRequest configures fast flattened artboard JPEG export.
type ExportArtboardDataURLRequest struct {
	DocumentID   int         `json:"documentId"`
	Bounds       PixelBounds `json:"bounds"`
	TargetWidth  int         `json:"targetWidth"`
	TargetHeight int         `json:"targetHeight"`
}

// ExportDataURLResult carries an encoded PNG or JPEG data URL ready for WebView reference slots.
type ExportDataURLResult struct {
	DataURL string `json:"dataUrl"`
	Width   int    `json:"width"`
	Height  int    `json:"height"`
}

func (h *Host) supportsLayerPack() bool {
	if h == nil || h.Client == nil || strings.TrimSpace(h.BridgeVersion) == "" {
		return false
	}
	cmp, err := CompareVersion(h.BridgeVersion, "0.4.0")
	return err == nil && cmp >= 0
}

// CaptureLayerThumbnails reads a downscaled composite + per-layer thumbnails (including hidden layers)
// in one zero-flash in-memory Export call on bridge v0.4.0+. Returns Supported=false on older bridges.
func (h *Host) CaptureLayerThumbnails(ctx context.Context, req LayerThumbnailsRequest) (*LayerThumbnailsResult, error) {
	if !h.supportsLayerPack() {
		return &LayerThumbnailsResult{Supported: false}, nil
	}
	maxEdge := req.MaxEdge
	if maxEdge <= 0 {
		maxEdge = 56
	}
	maxCount := req.MaxCount
	if maxCount <= 0 {
		maxCount = 128
	}
	compEdge := req.CompEdge
	if compEdge < 0 {
		compEdge = 0
	}
	callArgs := map[string]any{
		"maxEdge":  maxEdge,
		"maxCount": maxCount,
		"compEdge": compEdge,
	}
	if req.DocumentID > 0 {
		callArgs["documentId"] = req.DocumentID
	}
	var info struct {
		DocumentID     int            `json:"documentId"`
		Depth          int            `json:"depth"`
		SheetToLayerID map[string]int `json:"sheetToLayerId"`
	}
	pixels, err := h.request(ctx, "captureLayerThumbnails", callArgs, &info)
	if err != nil {
		return nil, err
	}
	pack, derr := decodeLayerPack(pixels)
	if derr != nil {
		// Older bridge or unsupported color mode (e.g. CMYK) -> let caller fall back cleanly.
		return &LayerThumbnailsResult{Supported: false}, nil
	}
	if len(pack.ICC) > 0 || info.DocumentID > 0 {
		CacheDocumentProfile(info.DocumentID, pack.ICC, info.Depth)
	}
	prof, perr := parseProfile(pack.ICC)
	needConvert := perr == nil && prof != nil && !prof.same(srgb)
	convert := func(img *image.NRGBA) image.Image {
		if needConvert {
			return prof.toSRGB(img, false)
		}
		return img
	}

	out := &LayerThumbnailsResult{
		Supported: true,
		DocWidth:  pack.DocWidth,
		DocHeight: pack.DocHeight,
		Layers:    make([]LayerThumbnailItem, 0, len(pack.Entries)),
	}
	type thumbJob struct {
		layerID int
		entry   LayerPackEntry
	}
	jobs := make([]thumbJob, 0, len(pack.Entries))
	for _, entry := range pack.Entries {
		if entry.SheetID == compositeSheetID {
			srgbImg := convert(entry.Img)
			nrgba, ok := srgbImg.(*image.NRGBA)
			if !ok {
				b := srgbImg.Bounds()
				nrgba = image.NewNRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
				draw.Copy(nrgba, image.Point{}, srgbImg, b, draw.Src, nil)
			}
			out.Composite = &LayerThumbnailItem{
				LayerID:    0,
				Width:      entry.Width,
				Height:     entry.Height,
				Bounds:     entry.Bounds,
				Visible:    true,
				DataBase64: base64.StdEncoding.EncodeToString(nrgba.Pix),
				Components: 4,
			}
			continue
		}
		layerID, ok := info.SheetToLayerID[strconv.FormatUint(uint64(entry.SheetID), 10)]
		if !ok || layerID <= 0 {
			// Group/artboard section markers are intentionally absent from SheetToLayerID.
			continue
		}
		jobs = append(jobs, thumbJob{layerID: layerID, entry: entry})
	}

	encoded := make([]LayerThumbnailItem, len(jobs))
	encodedOK := make([]bool, len(jobs))
	encodeOne := func(idx int) {
		job := jobs[idx]
		srgbImg := convert(job.entry.Img)
		dataURL, eerr := encodePNGDataURL(srgbImg)
		if eerr != nil {
			return
		}
		encoded[idx] = LayerThumbnailItem{
			LayerID: job.layerID,
			Width:   job.entry.Width,
			Height:  job.entry.Height,
			Bounds:  job.entry.Bounds,
			Visible: job.entry.Flags&1 != 0,
			DataURL: dataURL,
		}
		encodedOK[idx] = true
	}

	if len(jobs) <= 4 {
		for i := range jobs {
			encodeOne(i)
		}
	} else {
		workers := min(runtime.GOMAXPROCS(0), 4, len(jobs))
		var wg sync.WaitGroup
		for w := range workers {
			wg.Add(1)
			go func(workerIdx int) {
				defer wg.Done()
				for i := workerIdx; i < len(jobs); i += workers {
					encodeOne(i)
				}
			}(w)
		}
		wg.Wait()
	}

	for i := range jobs {
		if encodedOK[i] {
			out.Layers = append(out.Layers, encoded[i])
		}
	}
	return out, nil
}

// ExportLayerDataURL exports a single layer as a compact PNG/JPEG data URL in one step.
// Plain raster, Smart Object, text, and full-mask layers stay zero-flash in-memory via
// HenjiBridge v0.4.0+ (scaled natively inside Photoshop); groups, layer effects, vector/filter
// masks, and partial masks fall back seamlessly to captureLayerPng with zero polling delay.
func (h *Host) ExportLayerDataURL(ctx context.Context, req ExportLayerDataURLRequest) (*ExportDataURLResult, error) {
	if req.LayerID <= 0 {
		return nil, errors.New("图层 ID 无效")
	}
	maxEdge := req.MaxEdge
	if maxEdge < 0 {
		maxEdge = 0
	}

	if h.supportsLayerPack() {
		var info struct {
			DocumentID int  `json:"documentId"`
			Depth      int  `json:"depth"`
			UsedDirect bool `json:"usedDirect"`
		}
		pixels, err := h.requestQuiet(ctx, "exportSingleLayerFast", map[string]any{
			"documentId": req.DocumentID,
			"layerId":    req.LayerID,
			"maxEdge":    maxEdge,
		}, &info)
		if err == nil && info.UsedDirect && len(pixels) > 0 {
			if pack, derr := decodeLayerPack(pixels); derr == nil && len(pack.Entries) == 1 {
				entry := pack.Entries[0]
				if len(pack.ICC) > 0 || info.DocumentID > 0 {
					CacheDocumentProfile(info.DocumentID, pack.ICC, info.Depth)
				}
				var srgbImg image.Image
				if prof, perr := parseProfile(pack.ICC); perr == nil {
					srgbImg = prof.toSRGB(entry.Img, false)
				} else if len(pack.ICC) == 0 {
					srgbImg = entry.Img
				}
				if srgbImg != nil {
					var (
						dataURL string
						eerr    error
					)
					if isOpaqueImage(srgbImg) {
						dataURL, eerr = encodeJPEGDataURL(srgbImg, 92)
					} else {
						dataURL, eerr = encodePNGDataURL(srgbImg)
					}
					if eerr == nil && dataURL != "" {
						return &ExportDataURLResult{
							DataURL: dataURL,
							Width:   entry.Width,
							Height:  entry.Height,
						}, nil
					}
				}
			}
		}
	}

	// Fallback for layer groups, visible layer effects, vector/smart-filter masks, or non-RGB docs.
	dir, err := os.MkdirTemp("", "henji-layer-url-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	path := filepath.Join(dir, "layer.png")
	args := map[string]any{
		"documentId":      req.DocumentID,
		"layerId":         req.LayerID,
		"path":            filepath.ToSlash(path),
		"trimTransparent": true,
	}
	if maxEdge > 0 {
		args["maxEdge"] = maxEdge
	}
	var out struct {
		Bounds [4]int `json:"bounds"`
	}
	if err := h.call(ctx, "captureLayerPng", args, &out); err != nil {
		return nil, err
	}
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) == 0 {
		return nil, err
	}
	w, hgt := 0, 0
	if cfg, cerr := png.DecodeConfig(bytes.NewReader(raw)); cerr == nil {
		w, hgt = cfg.Width, cfg.Height
	}
	return &ExportDataURLResult{
		DataURL: "data:image/png;base64," + base64.StdEncoding.EncodeToString(raw),
		Width:   w,
		Height:  hgt,
	}, nil
}

// ExportArtboardDataURL captures an artboard region and encodes a white-matted JPEG directly in Go,
// eliminating multi-megabyte raw-pixel JSON hops and pure-JS DCT encoding.
func (h *Host) ExportArtboardDataURL(ctx context.Context, req ExportArtboardDataURLRequest) (*ExportDataURLResult, error) {
	w := max(1, req.TargetWidth)
	hgt := max(1, req.TargetHeight)
	got, err := h.CaptureRegion(ctx, CaptureRegionRequest{
		DocumentID:   req.DocumentID,
		SourceBounds: &req.Bounds,
		TargetWidth:  w,
		TargetHeight: hgt,
		ApplyAlpha:   true,
	})
	if err != nil {
		return nil, err
	}
	var img *image.NRGBA
	if got != nil && got.Width > 0 && got.Height > 0 && len(got.Data) >= got.Width*got.Height*got.Components {
		img = image.NewNRGBA(image.Rect(0, 0, got.Width, got.Height))
		n := got.Width * got.Height
		if got.Components == 3 {
			for i := 0; i < n; i++ {
				s := i * 3
				d := i * 4
				img.Pix[d] = got.Data[s]
				img.Pix[d+1] = got.Data[s+1]
				img.Pix[d+2] = got.Data[s+2]
				img.Pix[d+3] = 0xff
			}
		} else if got.Components == 4 {
			copy(img.Pix, got.Data[:n*4])
		} else {
			for i := 0; i < len(img.Pix); i++ {
				img.Pix[i] = 0xff
			}
		}
		w, hgt = got.Width, got.Height
	} else {
		img = image.NewNRGBA(image.Rect(0, 0, w, hgt))
		for i := 0; i < len(img.Pix); i++ {
			img.Pix[i] = 0xff
		}
	}
	dataURL, err := encodeJPEGDataURL(img, 92)
	if err != nil {
		return nil, err
	}
	return &ExportDataURLResult{
		DataURL: dataURL,
		Width:   w,
		Height:  hgt,
	}, nil
}

var (
	iccCacheMu sync.RWMutex
	docICCs    = map[int][]byte{}
	docDepths  = map[int]int{}
)

// CacheDocumentProfile remembers the ICC profile and bit depth seen for a document.
func CacheDocumentProfile(docID int, icc []byte, depth int) {
	if docID <= 0 {
		return
	}
	iccCacheMu.Lock()
	if len(icc) > 0 {
		cp := make([]byte, len(icc))
		copy(cp, icc)
		docICCs[docID] = cp
	} else {
		delete(docICCs, docID)
	}
	if depth > 0 {
		docDepths[docID] = depth
	}
	iccCacheMu.Unlock()
}

func cachedDocumentProfile(docID int) (icc []byte, depth int, ok bool) {
	iccCacheMu.RLock()
	defer iccCacheMu.RUnlock()
	depth, ok = docDepths[docID]
	if raw, exists := docICCs[docID]; exists {
		icc = make([]byte, len(raw))
		copy(icc, raw)
	}
	return icc, depth, ok
}

// Call invokes a named host.jsx API method and decodes its JSON result into out.
func (h *Host) Call(ctx context.Context, name string, args, out any) error {
	return h.call(ctx, name, args, out)
}

// RawCall invokes a named host.jsx API method and returns its decoded JSON value.
func (h *Host) RawCall(ctx context.Context, name string, args any) (any, error) {
	var raw any
	if err := h.call(ctx, name, args, &raw); err != nil {
		return nil, err
	}
	return raw, nil
}

// CaptureRegion reads document composite pixels, a single layer, or selection mask in sRGB 8-bit.
// Composite reads go directly through HenjiBridge.8li memory capture (~0.2s) with ICC -> sRGB conversion.
// Very large regions requesting small previews or documents exceeding memory capture limits automatically
// take the cropped + downscaled host.jsx path so Photoshop stays responsive on 10,000+ px canvases.
func (h *Host) CaptureRegion(ctx context.Context, req CaptureRegionRequest) (*CaptureRegionResult, error) {
	if req.LayerID > 0 {
		return h.captureLayerRegion(ctx, req)
	}

	// Fast zero-flash mipmap composite path (bridge v0.4.0+): reads Photoshop's native
	// downscaled document composite (ignoring active selection) so canvas thumbnails,
	// artboard previews, and red-box full-canvas references never ship 50MB+ raw pixels
	// or flash a duplicate document tab.
	pyramidEdge, pyramidSrcArea, pyramidDstArea, canPyramid := 0, int64(0), int64(0), false
	if !req.SelectionOnly && h.supportsLayerPack() && req.DocumentWidth > 0 && req.DocumentHeight > 0 && req.TargetWidth > 0 && req.TargetHeight > 0 {
		pyramidEdge, pyramidSrcArea, pyramidDstArea, canPyramid = computePyramidCompEdge(
			req.DocumentWidth, req.DocumentHeight, req.SourceBounds, req.TargetWidth, req.TargetHeight,
		)
		if canPyramid && (pyramidSrcArea > pyramidDstArea*4 || req.SkipFallbackExport) {
			if fastRes, ok := h.captureScaledComposite(ctx, req, pyramidEdge); ok {
				return fastRes, nil
			}
		}
	}

	// Fast path for large-canvas previews (e.g. 10,000x10,000 -> 512x512): avoid shipping 400MB+ over IPC.
	skipRawMemoryCapture := false
	if !req.SelectionOnly && req.SourceBounds != nil && req.TargetWidth > 0 && req.TargetHeight > 0 {
		srcArea := int64(req.SourceBounds.Right-req.SourceBounds.Left) * int64(req.SourceBounds.Bottom-req.SourceBounds.Top)
		dstArea := int64(req.TargetWidth) * int64(req.TargetHeight)
		if srcArea > 25_000_000 && dstArea <= 4_500_000 {
			skipRawMemoryCapture = true
		}
	}

	var (
		capLeft, capTop, capRight, capBottom int
		img                                  image.Image
		mask                                 *image.Gray
		icc                                  []byte
		srgbImg                              image.Image
		needFullExport                       = skipRawMemoryCapture
	)

	if !skipRawMemoryCapture {
		var callArgs map[string]any
		if req.DocumentID > 0 {
			callArgs = map[string]any{"documentId": req.DocumentID}
		}
		var info struct {
			DocumentID int `json:"documentId"`
			Depth      int `json:"depth"`
			History    int `json:"history"`
		}
		pixels, err := h.request(ctx, "capturePixels", callArgs, &info)
		if err != nil {
			return nil, err
		}
		capBounds, decImg, decMask, decICC, derr := decodePixels(pixels)
		if derr == nil {
			img, mask, icc = decImg, decMask, decICC
			CacheDocumentProfile(info.DocumentID, icc, info.Depth)
			capLeft, capTop, capRight, capBottom = int(capBounds[0]), int(capBounds[1]), int(capBounds[2]), int(capBounds[3])
			if req.SelectionOnly {
				if mask == nil {
					return &CaptureRegionResult{HasSelection: false}, nil
				}
				return extractGrayRegion(mask, capLeft, capTop, req.SourceBounds, req.TargetWidth, req.TargetHeight), nil
			}
			if req.SourceBounds != nil && !req.SkipFallbackExport {
				if req.SourceBounds.Left < capLeft || req.SourceBounds.Top < capTop ||
					req.SourceBounds.Right > capRight || req.SourceBounds.Bottom > capBottom {
					needFullExport = true
				}
			}
			if img != nil && !needFullExport {
				if profile, perr := parseProfile(icc); perr == nil {
					srgbImg = profile.toSRGB(img, false)
				} else if len(icc) == 0 {
					srgbImg = img
				}
			}
		} else if req.SelectionOnly {
			return &CaptureRegionResult{HasSelection: false}, nil
		}
	}

	if srgbImg == nil && canPyramid {
		if fastRes, ok := h.captureScaledComposite(ctx, req, pyramidEdge); ok {
			fastRes.HasSelection = mask != nil
			return fastRes, nil
		}
	}

	if srgbImg == nil {
		if req.SkipFallbackExport {
			// Caller requested zero-flash memory-only capture (e.g. @-mention artboard thumbnails);
			// never flash a duplicate document tab in Photoshop on fallback.
			return &CaptureRegionResult{
				Width:        0,
				Height:       0,
				Components:   4,
				HasSelection: mask != nil,
			}, nil
		}
		// Fallback for non-RGB, 32-bit, table ICC, >900MB canvases, large-canvas previews, or bounds outside selection.
		dir, err := os.MkdirTemp("", "henji-cap-")
		if err != nil {
			return nil, err
		}
		defer os.RemoveAll(dir)
		path := filepath.Join(dir, "capture.png")
		exportArgs := map[string]any{"path": filepath.ToSlash(path)}
		if req.DocumentID > 0 {
			exportArgs["documentId"] = req.DocumentID
		}
		if req.SourceBounds != nil {
			exportArgs["bounds"] = [4]int{req.SourceBounds.Left, req.SourceBounds.Top, req.SourceBounds.Right, req.SourceBounds.Bottom}
			capLeft, capTop = req.SourceBounds.Left, req.SourceBounds.Top
		}
		if req.TargetWidth > 0 && req.TargetHeight > 0 {
			exportArgs["targetWidth"] = req.TargetWidth
			exportArgs["targetHeight"] = req.TargetHeight
		}
		if err := h.call(ctx, "capture", exportArgs, new(bool)); err != nil {
			return nil, err
		}
		f, err := os.Open(path)
		if err != nil {
			return nil, err
		}
		defer f.Close()
		srgbImg, err = png.Decode(f)
		if err != nil {
			return nil, err
		}
		if req.SourceBounds != nil {
			// Already cropped (and optionally downscaled in Photoshop) to requested sourceBounds.
			capRight = req.SourceBounds.Right
			capBottom = req.SourceBounds.Bottom
			// Pass nil reqBounds so extractColorRegion uses the full already-cropped image directly.
			res := extractColorRegion(srgbImg, capLeft, capTop, capLeft+srgbImg.Bounds().Dx(), capTop+srgbImg.Bounds().Dy(), nil, req.TargetWidth, req.TargetHeight, req.ApplyAlpha, mask != nil)
			res.SourceBounds = *req.SourceBounds
			return res, nil
		}
	}

	return extractColorRegion(srgbImg, capLeft, capTop, capRight, capBottom, req.SourceBounds, req.TargetWidth, req.TargetHeight, req.ApplyAlpha, mask != nil), nil
}

func (h *Host) captureLayerRegion(ctx context.Context, req CaptureRegionRequest) (*CaptureRegionResult, error) {
	// Bridge v0.4.0+ zero-flash in-memory single-layer read via ReadLayerDesc.
	if h.supportsLayerPack() {
		maxEdge := 0
		if req.SourceBounds == nil && (req.TargetWidth > 0 || req.TargetHeight > 0) {
			maxEdge = max(req.TargetWidth, req.TargetHeight)
		}
		var info struct {
			DocumentID int `json:"documentId"`
			Depth      int `json:"depth"`
		}
		pixels, err := h.requestQuiet(ctx, "captureSingleLayerPixels", map[string]any{
			"documentId": req.DocumentID,
			"layerId":    req.LayerID,
			"maxEdge":    maxEdge,
		}, &info)
		if err == nil && len(pixels) > 0 {
			if pack, derr := decodeLayerPack(pixels); derr == nil && len(pack.Entries) == 1 {
				entry := pack.Entries[0]
				if len(pack.ICC) > 0 || info.DocumentID > 0 {
					CacheDocumentProfile(info.DocumentID, pack.ICC, info.Depth)
				}
				var srgbImg image.Image
				if prof, perr := parseProfile(pack.ICC); perr == nil {
					srgbImg = prof.toSRGB(entry.Img, false)
				} else if len(pack.ICC) == 0 {
					srgbImg = entry.Img
				}
				if srgbImg != nil {
					var reqBounds *PixelBounds
					if maxEdge == 0 {
						reqBounds = req.SourceBounds
					}
					res := extractColorRegion(
						srgbImg,
						entry.Bounds.Left,
						entry.Bounds.Top,
						entry.Bounds.Right,
						entry.Bounds.Bottom,
						reqBounds,
						req.TargetWidth,
						req.TargetHeight,
						req.ApplyAlpha,
						false,
					)
					if reqBounds == nil {
						res.SourceBounds = entry.Bounds
					}
					return res, nil
				}
			}
		}
	}

	dir, err := os.MkdirTemp("", "henji-layer-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	path := filepath.Join(dir, "layer.png")
	args := map[string]any{
		"documentId": req.DocumentID,
		"layerId":    req.LayerID,
		"path":       filepath.ToSlash(path),
	}
	if req.SourceBounds != nil {
		args["bounds"] = [4]int{req.SourceBounds.Left, req.SourceBounds.Top, req.SourceBounds.Right, req.SourceBounds.Bottom}
	}
	if req.TargetWidth > 0 && req.TargetHeight > 0 {
		args["targetWidth"] = req.TargetWidth
		args["targetHeight"] = req.TargetHeight
	}
	var out struct {
		Bounds [4]int `json:"bounds"`
	}
	if err := h.call(ctx, "captureLayerPng", args, &out); err != nil {
		return nil, err
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	img, err := png.Decode(f)
	if err != nil {
		return nil, err
	}
	res := extractColorRegion(img, out.Bounds[0], out.Bounds[1], out.Bounds[0]+img.Bounds().Dx(), out.Bounds[1]+img.Bounds().Dy(), nil, req.TargetWidth, req.TargetHeight, req.ApplyAlpha, false)
	res.SourceBounds = PixelBounds{Left: out.Bounds[0], Top: out.Bounds[1], Right: out.Bounds[2], Bottom: out.Bounds[3]}
	return res, nil
}

func extractGrayRegion(mask *image.Gray, originX, originY int, reqBounds *PixelBounds, targetW, targetH int) *CaptureRegionResult {
	b := mask.Bounds()
	crop := b
	outBounds := PixelBounds{Left: originX, Top: originY, Right: originX + b.Dx(), Bottom: originY + b.Dy()}
	if reqBounds != nil {
		cl := max(originX, reqBounds.Left)
		ct := max(originY, reqBounds.Top)
		cr := min(originX+b.Dx(), reqBounds.Right)
		cb := min(originY+b.Dy(), reqBounds.Bottom)
		if cr <= cl || cb <= ct {
			return &CaptureRegionResult{HasSelection: false}
		}
		crop = image.Rect(cl-originX, ct-originY, cr-originX, cb-originY)
		outBounds = PixelBounds{Left: cl, Top: ct, Right: cr, Bottom: cb}
	}
	w, h := crop.Dx(), crop.Dy()
	dstW, dstH := w, h
	if targetW > 0 && targetH > 0 && (targetW < w || targetH < h) {
		dstW, dstH = targetW, targetH
	}
	dst := image.NewGray(image.Rect(0, 0, dstW, dstH))
	if dstW == w && dstH == h {
		draw.Copy(dst, image.Point{}, mask, crop, draw.Src, nil)
	} else {
		draw.BiLinear.Scale(dst, dst.Rect, mask, crop, draw.Src, nil)
	}
	return &CaptureRegionResult{
		Width:        dstW,
		Height:       dstH,
		Components:   1,
		SourceBounds: outBounds,
		Data:         dst.Pix,
		HasSelection: true,
	}
}

func extractColorRegion(img image.Image, originX, originY, originRight, originBottom int, reqBounds *PixelBounds, targetW, targetH int, applyAlpha, hasSelection bool) *CaptureRegionResult {
	b := img.Bounds()
	crop := b
	outBounds := PixelBounds{Left: originX, Top: originY, Right: originX + b.Dx(), Bottom: originY + b.Dy()}
	if reqBounds != nil {
		cl := max(originX, reqBounds.Left)
		ct := max(originY, reqBounds.Top)
		cr := min(originRight, reqBounds.Right)
		cb := min(originBottom, reqBounds.Bottom)
		if cr <= cl || cb <= ct {
			comps := 4
			if applyAlpha {
				comps = 3
			}
			return &CaptureRegionResult{
				Width:        0,
				Height:       0,
				Components:   comps,
				HasSelection: hasSelection,
			}
		}
		crop = image.Rect(b.Min.X+(cl-originX), b.Min.Y+(ct-originY), b.Min.X+(cr-originX), b.Min.Y+(cb-originY))
		outBounds = PixelBounds{Left: cl, Top: ct, Right: cr, Bottom: cb}
	}
	w, h := crop.Dx(), crop.Dy()
	dstW, dstH := w, h
	if targetW > 0 && targetH > 0 && (targetW < w || targetH < h) {
		dstW, dstH = targetW, targetH
	}
	rgba := image.NewNRGBA(image.Rect(0, 0, dstW, dstH))
	if dstW == w && dstH == h {
		draw.Copy(rgba, image.Point{}, img, crop, draw.Src, nil)
	} else {
		draw.BiLinear.Scale(rgba, rgba.Rect, img, crop, draw.Src, nil)
	}
	return finalizeColorRegion(rgba, outBounds, applyAlpha, hasSelection)
}

func computePyramidCompEdge(docW, docH int, reqBounds *PixelBounds, targetW, targetH int) (compEdge int, srcArea int64, dstArea int64, ok bool) {
	if docW <= 0 || docH <= 0 || targetW <= 0 || targetH <= 0 {
		return 0, 0, 0, false
	}
	reqW, reqH := docW, docH
	if reqBounds != nil {
		cl := max(0, reqBounds.Left)
		ct := max(0, reqBounds.Top)
		cr := min(docW, reqBounds.Right)
		cb := min(docH, reqBounds.Bottom)
		if cr <= cl || cb <= ct {
			return 0, 0, 0, false
		}
		reqW, reqH = cr-cl, cb-ct
	}
	srcArea = int64(reqW) * int64(reqH)
	dstArea = int64(targetW) * int64(targetH)
	effW := min(targetW, reqW)
	effH := min(targetH, reqH)
	needMax := math.Max(
		float64(docW)*float64(effW)/float64(reqW),
		float64(docH)*float64(effH)/float64(reqH),
	)
	if needMax > 1024 {
		return 0, srcArea, dstArea, false
	}
	compEdge = int(math.Ceil(needMax * 1.25))
	if compEdge < 16 {
		compEdge = 16
	}
	if docMax := max(docW, docH); compEdge > docMax {
		compEdge = docMax
	}
	if compEdge > 1024 {
		compEdge = 1024
	}
	return compEdge, srcArea, dstArea, true
}

func (h *Host) captureScaledComposite(ctx context.Context, req CaptureRegionRequest, compEdge int) (*CaptureRegionResult, bool) {
	callArgs := map[string]any{
		"maxEdge":      8,
		"maxCount":     1,
		"compEdge":     compEdge,
		"skipLayerMap": true,
	}
	if req.DocumentID > 0 {
		callArgs["documentId"] = req.DocumentID
	}
	var info struct {
		DocumentID int `json:"documentId"`
		Depth      int `json:"depth"`
	}
	pixels, err := h.requestQuiet(ctx, "captureLayerThumbnails", callArgs, &info)
	if err != nil || len(pixels) == 0 {
		return nil, false
	}
	pack, derr := decodeLayerPack(pixels)
	if derr != nil || !pack.HasComposite {
		return nil, false
	}
	if len(pack.ICC) > 0 || info.DocumentID > 0 {
		CacheDocumentProfile(info.DocumentID, pack.ICC, info.Depth)
	}
	var compEntry *LayerPackEntry
	for i := range pack.Entries {
		if pack.Entries[i].SheetID == compositeSheetID {
			compEntry = &pack.Entries[i]
			break
		}
	}
	if compEntry == nil || compEntry.Img == nil {
		return nil, false
	}
	var srgbImg image.Image
	if prof, perr := parseProfile(pack.ICC); perr == nil {
		srgbImg = prof.toSRGB(compEntry.Img, false)
	} else if len(pack.ICC) == 0 {
		srgbImg = compEntry.Img
	} else {
		return nil, false
	}
	res := extractScaledCompositeRegion(srgbImg, compEntry.Bounds, req.SourceBounds, req.TargetWidth, req.TargetHeight, req.ApplyAlpha)
	return res, res != nil
}

func extractScaledCompositeRegion(img image.Image, docBounds PixelBounds, reqBounds *PixelBounds, targetW, targetH int, applyAlpha bool) *CaptureRegionResult {
	b := img.Bounds()
	compW, compH := b.Dx(), b.Dy()
	docW := docBounds.Right - docBounds.Left
	docH := docBounds.Bottom - docBounds.Top
	if compW <= 0 || compH <= 0 || docW <= 0 || docH <= 0 {
		return nil
	}
	cl, ct, cr, cb := docBounds.Left, docBounds.Top, docBounds.Right, docBounds.Bottom
	if reqBounds != nil {
		cl = max(docBounds.Left, reqBounds.Left)
		ct = max(docBounds.Top, reqBounds.Top)
		cr = min(docBounds.Right, reqBounds.Right)
		cb = min(docBounds.Bottom, reqBounds.Bottom)
		if cr <= cl || cb <= ct {
			return nil
		}
	}
	scaleX := float64(compW) / float64(docW)
	scaleY := float64(compH) / float64(docH)
	sx0 := int(math.Floor(float64(cl-docBounds.Left) * scaleX))
	sy0 := int(math.Floor(float64(ct-docBounds.Top) * scaleY))
	sx1 := int(math.Ceil(float64(cr-docBounds.Left) * scaleX))
	sy1 := int(math.Ceil(float64(cb-docBounds.Top) * scaleY))
	sx0 = max(0, min(compW-1, sx0))
	sy0 = max(0, min(compH-1, sy0))
	sx1 = max(sx0+1, min(compW, sx1))
	sy1 = max(sy0+1, min(compH, sy1))
	crop := image.Rect(b.Min.X+sx0, b.Min.Y+sy0, b.Min.X+sx1, b.Min.Y+sy1)

	reqW, reqH := cr-cl, cb-ct
	dstW, dstH := reqW, reqH
	if targetW > 0 && targetH > 0 && (targetW < reqW || targetH < reqH) {
		dstW, dstH = targetW, targetH
	}
	rgba := image.NewNRGBA(image.Rect(0, 0, dstW, dstH))
	if crop.Dx() == dstW && crop.Dy() == dstH {
		draw.Copy(rgba, image.Point{}, img, crop, draw.Src, nil)
	} else {
		draw.BiLinear.Scale(rgba, rgba.Rect, img, crop, draw.Src, nil)
	}
	return finalizeColorRegion(rgba, PixelBounds{Left: cl, Top: ct, Right: cr, Bottom: cb}, applyAlpha, false)
}

func finalizeColorRegion(rgba *image.NRGBA, outBounds PixelBounds, applyAlpha, hasSelection bool) *CaptureRegionResult {
	dstW, dstH := rgba.Bounds().Dx(), rgba.Bounds().Dy()
	if !applyAlpha {
		return &CaptureRegionResult{
			Width:        dstW,
			Height:       dstH,
			Components:   4,
			SourceBounds: outBounds,
			Data:         rgba.Pix,
			HasSelection: hasSelection,
		}
	}
	// White-matted 3-channel RGB matching UXP imaging.getPixels({ applyAlpha: true }).
	rgb := make([]byte, dstW*dstH*3)
	for i := 0; i < dstW*dstH; i++ {
		s := i * 4
		d := i * 3
		a := uint32(rgba.Pix[s+3])
		if a == 255 {
			rgb[d] = rgba.Pix[s]
			rgb[d+1] = rgba.Pix[s+1]
			rgb[d+2] = rgba.Pix[s+2]
		} else if a == 0 {
			rgb[d], rgb[d+1], rgb[d+2] = 255, 255, 255
		} else {
			inv := 255 - a
			rgb[d] = uint8((uint32(rgba.Pix[s])*a + 255*inv + 127) / 255)
			rgb[d+1] = uint8((uint32(rgba.Pix[s+1])*a + 255*inv + 127) / 255)
			rgb[d+2] = uint8((uint32(rgba.Pix[s+2])*a + 255*inv + 127) / 255)
		}
	}
	return &CaptureRegionResult{
		Width:        dstW,
		Height:       dstH,
		Components:   3,
		SourceBounds: outBounds,
		Data:         rgb,
		HasSelection: hasSelection,
	}
}

// PrepareColorAccuratePNG decodes raw raster bytes (PNG/JPEG/WebP), converts from sRGB
// to the target document's ICC profile when known, and writes a tagged PNG at destPath.
// Returns the decoded natural image width & height.
func (h *Host) PrepareColorAccuratePNG(ctx context.Context, docID int, rawBytes []byte, destPath string) (int, int, error) {
	return h.PrepareColorAccuratePNGWithProfile(ctx, docID, "", rawBytes, destPath)
}

func isKnownSRGBProfileName(name string) bool {
	n := strings.ToLower(strings.TrimSpace(name))
	return strings.HasPrefix(n, "srgb ") || n == "srgb"
}

var pngSignatureBytes = []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}

// pngHasColorSpaceChunk scans PNG chunks up to IDAT without decoding pixel data.
func pngHasColorSpaceChunk(raw []byte) bool {
	if len(raw) < 33 || !bytes.Equal(raw[:8], pngSignatureBytes) {
		return false
	}
	pos := 8
	for pos+12 <= len(raw) {
		chunkLen := int(binary.BigEndian.Uint32(raw[pos : pos+4]))
		if chunkLen < 0 || pos+12+chunkLen > len(raw) {
			return false
		}
		typ := string(raw[pos+4 : pos+8])
		if typ == "sRGB" || typ == "iCCP" {
			return true
		}
		if typ == "IDAT" {
			return false
		}
		pos += 12 + chunkLen
	}
	return false
}

// writeFastSRGBPNG writes an existing PNG directly to disk with zero pixel decode/re-encode,
// splicing an sRGB chunk right after IHDR when the PNG carries no color-space chunk yet.
func writeFastSRGBPNG(raw []byte, destPath string) (int, int, bool, error) {
	if len(raw) < 33 || !bytes.Equal(raw[:8], pngSignatureBytes) || string(raw[12:16]) != "IHDR" {
		return 0, 0, false, nil
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(raw))
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 {
		return 0, 0, false, nil
	}
	out := raw
	if !pngHasColorSpaceChunk(raw) && len(srgbChunk) > 0 {
		ihdrLen := int(binary.BigEndian.Uint32(raw[8:12]))
		splitAt := 8 + 12 + ihdrLen
		if splitAt > 8 && splitAt <= len(raw) {
			buf := make([]byte, 0, len(raw)+len(srgbChunk))
			buf = append(buf, raw[:splitAt]...)
			buf = append(buf, srgbChunk...)
			buf = append(buf, raw[splitAt:]...)
			out = buf
		}
	}
	if err := os.WriteFile(destPath, out, 0o600); err != nil {
		return 0, 0, true, err
	}
	return cfg.Width, cfg.Height, true, nil
}

// PrepareColorAccuratePNGWithProfile avoids probing huge canvases over capturePixels when
// fullState already reports that the target document uses sRGB, and uses a zero-reencode
// fast path when the source is already an sRGB PNG.
func (h *Host) PrepareColorAccuratePNGWithProfile(ctx context.Context, docID int, docProfileName string, rawBytes []byte, destPath string) (int, int, error) {
	icc, depth, ok := cachedDocumentProfile(docID)
	if !ok && docID > 0 && !isKnownSRGBProfileName(docProfileName) {
		// Probe ICC once via fast capturePixels so pure text-to-image on Adobe RGB docs is also color-accurate.
		var info struct {
			DocumentID int `json:"documentId"`
			Depth      int `json:"depth"`
		}
		if pixels, perr := h.requestQuiet(ctx, "capturePixels", map[string]any{"documentId": docID}, &info); perr == nil && len(pixels) > 0 {
			if _, _, _, probeICC, derr := decodePixels(pixels); derr == nil {
				CacheDocumentProfile(info.DocumentID, probeICC, info.Depth)
				icc, depth = probeICC, info.Depth
			}
		}
	}

	var targetProfile *profile
	isSRGBTarget := isKnownSRGBProfileName(docProfileName)
	if !isSRGBTarget && len(icc) > 0 {
		if p, perr := parseProfile(icc); perr == nil {
			targetProfile = p
			isSRGBTarget = p.same(srgb)
		}
	}

	if isSRGBTarget || len(icc) == 0 {
		if fw, fh, handled, ferr := writeFastSRGBPNG(rawBytes, destPath); handled {
			return fw, fh, ferr
		}
	}

	img, _, err := image.Decode(bytes.NewReader(rawBytes))
	if err != nil {
		return 0, 0, fmt.Errorf("解码待置入图像失败：%w", err)
	}
	b := img.Bounds()
	w, hgt := b.Dx(), b.Dy()
	if w <= 0 || hgt <= 0 {
		return 0, 0, errors.New("图像尺寸无效")
	}

	chunk := srgbChunk
	outImg := img
	if !isSRGBTarget && targetProfile != nil {
		outImg = targetProfile.fromSRGB(img, depth > 8)
		chunk = iccChunk(icc)
	}
	if err := writePNG(destPath, outImg, chunk); err != nil {
		return 0, 0, err
	}
	return w, hgt, nil
}

// WriteGrayscaleMaskPNG writes an 8-bit grayscale mask buffer (width*height bytes)
// as a transparent-alpha PNG ready for host.jsx loadSelectionFromAlphaFile.
func WriteGrayscaleMaskPNG(destPath string, gray []byte, width, height int) error {
	if width <= 0 || height <= 0 || len(gray) < width*height {
		return errors.New("蒙版数据尺寸无效")
	}
	dst := image.NewNRGBA(image.Rect(0, 0, width, height))
	for i := 0; i < width*height; i++ {
		dst.Pix[i*4+3] = gray[i]
	}
	return writePNG(destPath, dst, nil)
}

// NormalizeGrayBuffer converts RGBA/RGB/Gray bytes into an 8-bit single-channel grayscale slice.
func NormalizeGrayBuffer(raw []byte, width, height, components int) ([]byte, error) {
	if width <= 0 || height <= 0 {
		return nil, errors.New("invalid mask dimensions")
	}
	n := width * height
	if components <= 1 {
		if len(raw) < n {
			return nil, errors.New("truncated grayscale mask")
		}
		out := make([]byte, n)
		copy(out, raw[:n])
		return out, nil
	}
	if len(raw) < n*components {
		return nil, errors.New("truncated multichannel mask")
	}
	out := make([]byte, n)
	if components == 2 {
		for i := 0; i < n; i++ {
			out[i] = raw[i*2]
		}
		return out, nil
	}
	for i := 0; i < n; i++ {
		off := i * components
		r := uint32(raw[off])
		g := uint32(raw[off+1])
		b := uint32(raw[off+2])
		out[i] = byte((19595*r + 38470*g + 7471*b + 32768) >> 16)
	}
	return out, nil
}
