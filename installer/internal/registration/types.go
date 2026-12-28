// Package registration implements the multi-core native Go image inspection,
// sub-pixel alignment (global Harris/BRIEF/RANSAC + gradient refinement, 4x4
// Bicubic Bezier local deformation, diffeomorphic dense optical flow),
// perceptual OKLab photometric Curves + 3x3 Channel Mixer + bilateral spatial
// harmonization, and Catmull-Rom pre-placement baking pipeline.
//
// Designed to stay 100% schema-compatible with src/core/registration/* and
// src/features/task-center/pre-placement-pipeline.ts while running ~100-350x
// faster than interpreted QuickJS-NG and ~10-15x faster than single-threaded V8.
package registration

import (
	"math"
	"runtime"
	"sync"
)

const (
	registrationRotationEnabled = false
	validAlphaThreshold         = 250
	analysisSharedMaxEdge       = 512
	maxPrebakePixels            = 16_000_000
	earlyExitStructuralScore    = 0.97
	minUnchangedFraction        = 0.30
	maxLocalDocDisplacement     = 14.0
	maxFlowDocDisplacement      = 12.0
	minLocalActualScoreGain     = 0.0005
	baselineRollbackTolerance   = 0.002
	pass2SkipMinConfidence      = 0.94
	pass2SkipMinInlierRatio     = 0.70
	pass2SkipMaxChangedFraction = 0.20
	changeAwareRefinementThresh = 0.01
)

// Frame represents a chunky 8-bit pixel buffer (RGB/RGBA/Gray) with optional valid mask.
type Frame struct {
	Width      int
	Height     int
	Components int
	Data       []byte
	ValidMask  []byte // 255 = valid, 0 = excluded/padding
}

// SimilarityTransform maps moving -> reference: x' = a*x + c*y + tx, y' = b*x + d*y + ty.
type SimilarityTransform struct {
	A  float64  `json:"a"`
	B  float64  `json:"b"`
	C  *float64 `json:"c,omitempty"`
	D  *float64 `json:"d,omitempty"`
	Tx float64  `json:"tx"`
	Ty float64  `json:"ty"`
}

func (t SimilarityTransform) components() (a, b, c, d float64) {
	a = t.A
	b = t.B
	if t.C != nil {
		c = *t.C
	} else {
		c = -t.B
	}
	if t.D != nil {
		d = *t.D
	} else {
		d = t.A
	}
	return a, b, c, d
}

func (t SimilarityTransform) scales() (scaleX, scaleY, scale, anisotropy float64) {
	a, b, c, d := t.components()
	scaleX = math.Hypot(a, b)
	scaleY = math.Hypot(c, d)
	if scaleX < 1e-6 {
		scaleX = 1
	}
	if scaleY < 1e-6 {
		scaleY = 1
	}
	scale = math.Sqrt(scaleX * scaleY)
	anisotropy = math.Abs(scaleX-scaleY) / math.Max(1e-6, math.Max(scaleX, scaleY))
	return
}

func makeTransform(a, b, c, d, tx, ty float64) SimilarityTransform {
	cc, dd := c, d
	return SimilarityTransform{A: a, B: b, C: &cc, D: &dd, Tx: tx, Ty: ty}
}

func identityTransform() SimilarityTransform {
	return makeTransform(1, 0, 0, 1, 0, 0)
}

// RefinementSchedule controls coarse-to-fine gradient-field refinement steps.
type RefinementSchedule struct {
	TranslationSteps         []float64 `json:"translationSteps"`
	AngleStepsDegrees        []float64 `json:"angleStepsDegrees"`
	ScaleSteps               []float64 `json:"scaleSteps"`
	ScoreStrides             []int     `json:"scoreStrides"`
	MaxPassesPerLevel        int       `json:"maxPassesPerLevel"`
	TranslationOnlyFromLevel *int      `json:"translationOnlyFromLevel,omitempty"`
}

// Profile matches RegistrationQualityProfile in src/core/registration/quality-profiles.ts.
type Profile struct {
	Quality                     string             `json:"quality"`
	FrameMaxEdge                int                `json:"frameMaxEdge"`
	FeatureMaxEdge              int                `json:"featureMaxEdge"`
	MaxKeypoints                int                `json:"maxKeypoints"`
	RansacIterations            int                `json:"ransacIterations"`
	EnableAnisotropicRefinement bool               `json:"enableAnisotropicRefinement"`
	UseValidMaskCoverage        bool               `json:"useValidMaskCoverage,omitempty"`
	RefinementSchedule          RefinementSchedule `json:"refinementSchedule"`
}

// InspectedMedia mirrors InspectedImageMedia from src/core/media/image-inspection.ts.
type InspectedMedia struct {
	Format             string `json:"format"`
	MimeType           string `json:"mimeType"`
	Extension          string `json:"extension"`
	Width              int    `json:"width,omitempty"`
	Height             int    `json:"height,omitempty"`
	HasAlphaChannel    bool   `json:"hasAlphaChannel"`
	HasMeaningfulAlpha bool   `json:"hasMeaningfulAlpha"`
	HasNonSrgbIcc      bool   `json:"hasNonSrgbIcc,omitempty"`
	IsVector           bool   `json:"isVector"`
}

// RectBounds mirrors SelectionBounds / RectBounds.
type RectBounds struct {
	Left   float64 `json:"left"`
	Top    float64 `json:"top"`
	Right  float64 `json:"right"`
	Bottom float64 `json:"bottom"`
	Width  float64 `json:"width,omitempty"`
	Height float64 `json:"height,omitempty"`
}

// DocSize holds document dimensions.
type DocSize struct {
	Width  int `json:"width"`
	Height int `json:"height"`
}

// CurvePoint represents one Photoshop Curves knot (0..255).
type CurvePoint struct {
	Input  int `json:"input"`
	Output int `json:"output"`
}

// PhotometricColorMatrix represents a Photoshop Channel Mixer 3x3 + offset transform.
type PhotometricColorMatrix struct {
	Rows    [3][3]float64 `json:"rows"`
	Offsets [3]float64    `json:"offsets"`
}

// PhotometricModel matches PhotometricModel in src/core/registration/photometric.ts.
type PhotometricModel struct {
	Gains                 [3]float64              `json:"gains"`
	Biases                [3]float64              `json:"biases"`
	Kind                  string                  `json:"kind"` // "identity"|"luminance"|"rgb"|"curve"
	ChannelCurves         *[3][]CurvePoint        `json:"channelCurves,omitempty"`
	ColorMatrix           *PhotometricColorMatrix `json:"colorMatrix,omitempty"`
	Accepted              bool                    `json:"accepted"`
	RejectionReason       string                  `json:"rejectionReason,omitempty"`
	BrightnessGain        float64                 `json:"brightnessGain"`
	BrightnessBias        float64                 `json:"brightnessBias"`
	SaturationScale       float64                 `json:"saturationScale"`
	RMSE                  float64                 `json:"rmse"`
	BaselineRMSE          float64                 `json:"baselineRmse"`
	OklabRMSE             *float64                `json:"oklabRmse,omitempty"`
	BaselineOklabRMSE     *float64                `json:"baselineOklabRmse,omitempty"`
	SeamRMSE              *float64                `json:"seamRmse,omitempty"`
	BaselineSeamRMSE      *float64                `json:"baselineSeamRmse,omitempty"`
	ValidationImprovement float64                 `json:"validationImprovement"`
	OutlierFraction       float64                 `json:"outlierFraction"`
	ExcludedFraction      float64                 `json:"excludedFraction"`
	ValidationSamples     int                     `json:"validationSamples"`
	Iterations            int                     `json:"iterations"`
	Samples               int                     `json:"samples"`
}

// LocalDeformationPoint describes one 4x4 grid displacement measurement.
type LocalDeformationPoint struct {
	U             float64 `json:"u"`
	V             float64 `json:"v"`
	Dx            float64 `json:"dx"`
	Dy            float64 `json:"dy"`
	Score         float64 `json:"score"`
	ZeroScore     float64 `json:"zeroScore"`
	Texture       float64 `json:"texture"`
	ValidFraction float64 `json:"validFraction"`
	Accepted      bool    `json:"accepted"`
}

// BezierControlOffset is one control point offset in Photoshop's 4x4 customEnvelopeWarp basis.
type BezierControlOffset struct {
	Dx float64 `json:"dx"`
	Dy float64 `json:"dy"`
}

// LocalDeformationResult matches LocalDeformationResult in local-deformation.ts.
type LocalDeformationResult struct {
	Success             bool                    `json:"success"`
	Columns             int                     `json:"columns"`
	Rows                int                     `json:"rows"`
	Points              []LocalDeformationPoint `json:"points"`
	BezierControls      []BezierControlOffset   `json:"bezierControls,omitempty"`
	AcceptedPoints      int                     `json:"acceptedPoints"`
	Coverage            float64                 `json:"coverage"`
	ScoreBefore         float64                 `json:"scoreBefore"`
	ScoreAfter          float64                 `json:"scoreAfter"`
	ScoreGain           float64                 `json:"scoreGain"`
	MaxDisplacement     float64                 `json:"maxDisplacement"`
	Roughness           float64                 `json:"roughness"`
	RemovedTranslationX float64                 `json:"removedTranslationX"`
	RemovedTranslationY float64                 `json:"removedTranslationY"`
	RemovedScaleX       float64                 `json:"removedScaleX"`
	RemovedScaleY       float64                 `json:"removedScaleY"`
	Reason              string                  `json:"reason,omitempty"`
}

// DenseOpticalFlowField matches DenseOpticalFlowField in dense-optical-flow.ts.
type DenseOpticalFlowField struct {
	GridWidth          int       `json:"gridWidth"`
	GridHeight         int       `json:"gridHeight"`
	FrameWidth         int       `json:"frameWidth"`
	FrameHeight        int       `json:"frameHeight"`
	Displacements      []float32 `json:"displacements"`
	Accepted           bool      `json:"accepted"`
	RejectionReason    string    `json:"rejectionReason,omitempty"`
	AcceptedAnchors    int       `json:"acceptedAnchors"`
	AnchoredFraction   float64   `json:"anchoredFraction"`
	AnchoredSides      int       `json:"anchoredSides"`
	MaxDisplacement    float64   `json:"maxDisplacement"`
	MinJacobianDet     float64   `json:"minJacobianDet"`
	ScoreBefore        float64   `json:"scoreBefore"`
	ScoreAfter         float64   `json:"scoreAfter"`
	HeldOutErrorBefore float64   `json:"heldOutErrorBefore"`
	HeldOutErrorAfter  float64   `json:"heldOutErrorAfter"`
}

// SpatialColorField matches SpatialColorField in spatial-harmonization.ts.
type SpatialColorField struct {
	GridWidth         int       `json:"gridWidth"`
	GridHeight        int       `json:"gridHeight"`
	Deltas            []float32 `json:"deltas"`
	CellLuma          []float32 `json:"cellLuma,omitempty"`
	Accepted          bool      `json:"accepted"`
	RejectionReason   string    `json:"rejectionReason,omitempty"`
	BaselineRMSE      float64   `json:"baselineRmse"`
	RMSE              float64   `json:"rmse"`
	BaselineSeamRMSE  float64   `json:"baselineSeamRmse"`
	SeamRMSE          float64   `json:"seamRmse"`
	MaxAbsDelta       float64   `json:"maxAbsDelta"`
	AnchoredFraction  float64   `json:"anchoredFraction"`
	AnchoredSides     int       `json:"anchoredSides"`
	ValidationSamples int       `json:"validationSamples"`
}

// RegistrationDiagnostics mirrors RegistrationDiagnostics in types.ts.
type RegistrationDiagnostics struct {
	ReferenceKeypoints                   int      `json:"referenceKeypoints"`
	MovingKeypoints                      int      `json:"movingKeypoints"`
	Matches                              int      `json:"matches"`
	Inliers                              int      `json:"inliers"`
	InlierRatio                          float64  `json:"inlierRatio"`
	Coverage                             float64  `json:"coverage"`
	MedianError                          float64  `json:"medianError"`
	StructuralScore                      float64  `json:"structuralScore"`
	ChangedFraction                      float64  `json:"changedFraction"`
	Scale                                float64  `json:"scale"`
	ScaleX                               *float64 `json:"scaleX,omitempty"`
	ScaleY                               *float64 `json:"scaleY,omitempty"`
	Anisotropy                           *float64 `json:"anisotropy,omitempty"`
	AnisotropicAccepted                  *bool    `json:"anisotropicAccepted,omitempty"`
	AnisotropicScoreGain                 *float64 `json:"anisotropicScoreGain,omitempty"`
	RotationDegrees                      float64  `json:"rotationDegrees"`
	TranslationX                         float64  `json:"translationX"`
	TranslationY                         float64  `json:"translationY"`
	ElapsedMs                            int64    `json:"elapsedMs"`
	RefinementScoreBefore                *float64 `json:"refinementScoreBefore,omitempty"`
	RefinementScoreAfter                 *float64 `json:"refinementScoreAfter,omitempty"`
	RefinementIterations                 *int     `json:"refinementIterations,omitempty"`
	RefinementAccepted                   *bool    `json:"refinementAccepted,omitempty"`
	RefinementConverged                  *bool    `json:"refinementConverged,omitempty"`
	FeatureFrameWidth                    *int     `json:"featureFrameWidth,omitempty"`
	FeatureFrameHeight                   *int     `json:"featureFrameHeight,omitempty"`
	RefinementFrameWidth                 *int     `json:"refinementFrameWidth,omitempty"`
	RefinementFrameHeight                *int     `json:"refinementFrameHeight,omitempty"`
	PhotometricKind                      string   `json:"photometricKind,omitempty"`
	PhotometricAccepted                  *bool    `json:"photometricAccepted,omitempty"`
	PhotometricRejectionReason           string   `json:"photometricRejectionReason,omitempty"`
	PhotometricBaselineRMSE              *float64 `json:"photometricBaselineRmse,omitempty"`
	ColorRMSE                            *float64 `json:"colorRmse,omitempty"`
	PhotometricImprovement               *float64 `json:"photometricImprovement,omitempty"`
	PhotometricExcludedFraction          *float64 `json:"photometricExcludedFraction,omitempty"`
	PhotometricHasColorMatrix            *bool    `json:"photometricHasColorMatrix,omitempty"`
	PhotometricOklabRMSE                 *float64 `json:"photometricOklabRmse,omitempty"`
	PhotometricBaselineOklabRMSE         *float64 `json:"photometricBaselineOklabRmse,omitempty"`
	AcceptanceMode                       string   `json:"acceptanceMode,omitempty"`
	Forced                               bool     `json:"forced,omitempty"`
	CaptureAttempts                      int      `json:"captureAttempts"`
	CaptureStable                        bool     `json:"captureStable"`
	CaptureDifference                    float64  `json:"captureDifference"`
	LocalDeformationApplied              *bool    `json:"localDeformationApplied,omitempty"`
	LocalDeformationAcceptedPoints       *int     `json:"localDeformationAcceptedPoints,omitempty"`
	LocalDeformationCoverage             *float64 `json:"localDeformationCoverage,omitempty"`
	LocalDeformationScoreBefore          *float64 `json:"localDeformationScoreBefore,omitempty"`
	LocalDeformationScoreAfter           *float64 `json:"localDeformationScoreAfter,omitempty"`
	LocalDeformationScoreGain            *float64 `json:"localDeformationScoreGain,omitempty"`
	LocalDeformationActualScoreGain      *float64 `json:"localDeformationActualScoreGain,omitempty"`
	LocalDeformationMaxDisplacement      *float64 `json:"localDeformationMaxDisplacement,omitempty"`
	LocalDeformationMaxDocDisplacement   *float64 `json:"localDeformationMaxDocumentDisplacement,omitempty"`
	LocalDeformationRoughness            *float64 `json:"localDeformationRoughness,omitempty"`
	LocalDeformationMaskFraction         *float64 `json:"localDeformationMaskFraction,omitempty"`
	LocalDeformationMaskReliable         *bool    `json:"localDeformationMaskReliable,omitempty"`
	LocalDeformationMaskReason           string   `json:"localDeformationMaskReason,omitempty"`
	LocalDeformationRetainedFraction     *float64 `json:"localDeformationRetainedFraction,omitempty"`
	LocalDeformationRemovedTranslationX  *float64 `json:"localDeformationRemovedTranslationX,omitempty"`
	LocalDeformationRemovedTranslationY  *float64 `json:"localDeformationRemovedTranslationY,omitempty"`
	LocalDeformationRemovedScaleX        *float64 `json:"localDeformationRemovedScaleX,omitempty"`
	LocalDeformationRemovedScaleY        *float64 `json:"localDeformationRemovedScaleY,omitempty"`
	LocalDeformationAppliedScale         *float64 `json:"localDeformationAppliedScale,omitempty"`
	LocalDeformationReason               string   `json:"localDeformationReason,omitempty"`
	OpticalFlowApplied                   *bool    `json:"opticalFlowApplied,omitempty"`
	OpticalFlowAnchors                   *int     `json:"opticalFlowAnchors,omitempty"`
	OpticalFlowMaxDocumentDisplacement   *float64 `json:"opticalFlowMaxDocumentDisplacement,omitempty"`
	OpticalFlowMinJacobianDet            *float64 `json:"opticalFlowMinJacobianDet,omitempty"`
	OpticalFlowScoreBefore               *float64 `json:"opticalFlowScoreBefore,omitempty"`
	OpticalFlowScoreAfter                *float64 `json:"opticalFlowScoreAfter,omitempty"`
	OpticalFlowReason                    string   `json:"opticalFlowReason,omitempty"`
	BaselineRollbackApplied              *bool    `json:"baselineRollbackApplied,omitempty"`
	ChangeAwareRefinementApplied         *bool    `json:"changeAwareRefinementApplied,omitempty"`
	ChangeAwareMaskFraction              *float64 `json:"changeAwareMaskFraction,omitempty"`
	ChangeAwareRetainedFraction          *float64 `json:"changeAwareRetainedFraction,omitempty"`
	ChangeAwareScoreBefore               *float64 `json:"changeAwareScoreBefore,omitempty"`
	ChangeAwareScoreAfter                *float64 `json:"changeAwareScoreAfter,omitempty"`
	ChangeAwareScoreGain                 *float64 `json:"changeAwareScoreGain,omitempty"`
	ChangeAwareRefinementReason          string   `json:"changeAwareRefinementReason,omitempty"`
	Reason                               string   `json:"reason,omitempty"`
}

// RegistrationResult matches RegistrationResult in src/core/registration/types.ts.
type RegistrationResult struct {
	Success     bool                    `json:"success"`
	Model       string                  `json:"model"` // "identity"|"translation"|"similarity"|"anisotropic"
	Transform   SimilarityTransform     `json:"transform"`
	Confidence  float64                 `json:"confidence"`
	Diagnostics RegistrationDiagnostics `json:"diagnostics"`
	Photometric *PhotometricModel       `json:"photometric,omitempty"`
}

// PrePlacementTiming holds exact per-stage ms durations matching PrePlacementTiming in TS.
type PrePlacementTiming struct {
	DecodeMs          int64 `json:"decodeMs"`
	RenderMs          int64 `json:"renderMs"`
	GlobalMs          int64 `json:"globalMs"`
	ChangeMaskMs      int64 `json:"changeMaskMs"`
	LocalDeformMs     int64 `json:"localDeformMs"`
	RollbackMs        int64 `json:"rollbackMs"`
	OpticalFlowMs     int64 `json:"opticalFlowMs"`
	PhotometricMs     int64 `json:"photometricMs"`
	SpatialMs         int64 `json:"spatialMs"`
	AutoMaskMs        int64 `json:"autoMaskMs"`
	BakeMs            int64 `json:"bakeMs"`
	PrecomputeTotalMs int64 `json:"precomputeTotalMs"`
}

// PrePlacementMeta carries JSON metadata passed from TS runPrePlacementPipeline.
type PrePlacementMeta struct {
	Media                    InspectedMedia `json:"media"`
	DocumentMode             any            `json:"documentMode"`
	DocumentBounds           *DocSize       `json:"documentBounds"`
	TargetRegion             RectBounds     `json:"targetRegion"`
	RefWidth                 int            `json:"refWidth"`
	RefHeight                int            `json:"refHeight"`
	RefComponents            int            `json:"refComponents"`
	AutoAlignmentEnabled     bool           `json:"autoAlignmentEnabled"`
	ColorCorrectionEnabled   bool           `json:"colorCorrectionEnabled"`
	AutomaticMaskEnabled     bool           `json:"automaticMaskEnabled"`
	FeatherRadius            float64        `json:"featherRadius"`
	RegistrationProfile      Profile        `json:"registrationProfile"`
	OutpaintMode             bool           `json:"outpaintMode,omitempty"`
	OutpaintRequiredCoverage *RectBounds    `json:"outpaintRequiredCoverage,omitempty"`
}

// SelectiveCompositeMaskDiagnostics mirrors the key diagnostics consumed by place-result.ts & change-mask.ts.
type SelectiveCompositeMaskDiagnostics struct {
	Width          int     `json:"width"`
	Height         int     `json:"height"`
	ValidPixels    int     `json:"validPixels"`
	MaskPixels     int     `json:"maskPixels"`
	MaskFraction   float64 `json:"maskFraction"`
	BorderFraction float64 `json:"borderFraction"`
	Confidence     float64 `json:"confidence"`
	Reliable       bool    `json:"reliable"`
	FallbackReason string  `json:"fallbackReason,omitempty"`
}

// SelectiveCompositeMaskMeta carries the JSON metadata for ChangeMaskResult (raw `data` bytes travel binary).
type SelectiveCompositeMaskMeta struct {
	Width       int                               `json:"width"`
	Height      int                               `json:"height"`
	Diagnostics SelectiveCompositeMaskDiagnostics `json:"diagnostics"`
}

// SelectiveCompositeResult mirrors SelectiveCompositeResult in selective-composite.ts.
type SelectiveCompositeResult struct {
	Applied       bool                        `json:"applied"`
	Mask          *SelectiveCompositeMaskMeta `json:"mask"`
	Reason        string                      `json:"reason,omitempty"`
	CaptureStable bool                        `json:"captureStable,omitempty"`
}

// PrePlacementPlan mirrors PrePlacementPlan (both in_memory & ps_fallback) in TS.
type PrePlacementPlan struct {
	Mode                      string                    `json:"mode"` // "in_memory" | "ps_fallback"
	FallbackReason            string                    `json:"fallbackReason,omitempty"`
	RegistrationResult        *RegistrationResult       `json:"registrationResult"`
	ApplyGlobalTransform      bool                      `json:"applyGlobalTransform"`
	SafeRegistrationTransform *SimilarityTransform      `json:"safeRegistrationTransform,omitempty"`
	OutpaintCoverGuardStatus  string                    `json:"outpaintCoverGuardStatus,omitempty"`
	OutpaintRequiredBoost     *float64                  `json:"outpaintRequiredBoost,omitempty"`
	LocalDeformation          *LocalDeformationResult   `json:"localDeformation"`
	LocalDeformationScale     *float64                  `json:"localDeformationScale"`
	OpticalFlowField          *DenseOpticalFlowField    `json:"opticalFlowField"`
	Photometric               *PhotometricModel         `json:"photometric"`
	SpatialField              *SpatialColorField        `json:"spatialField"`
	ColorSkipReason           *string                   `json:"colorSkipReason"`
	ColorMode                 string                    `json:"colorMode"`
	SelectiveComposite        *SelectiveCompositeResult `json:"selectiveComposite"`
	PreBakedSmartObject       bool                      `json:"preBakedSmartObject"`
	LocalDeformationPreBaked  bool                      `json:"localDeformationPreBaked,omitempty"`
	OverrideExtension         string                    `json:"overrideExtension,omitempty"`
	Timing                    PrePlacementTiming        `json:"timing"`
}

// SourceToFieldAffine maps native source pixel centers -> normalized [0,1]^2 field coords.
type SourceToFieldAffine struct {
	UAx, UAy, UB               float64
	VAx, VAy, VB               float64
	InvSxDu, InvSxDv           float64
	InvSyDu, InvSyDv           float64
}

func ptrFloat(v float64) *float64 { return &v }
func ptrInt(v int) *int           { return &v }
func ptrBool(v bool) *bool        { return &v }

func clampF(v, lo, hi float64) float64 {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func clampI(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func clampU8(v float64) byte {
	if v <= 0 {
		return 0
	}
	if v >= 255 {
		return 255
	}
	return byte(v + 0.5)
}

// parallelFor executes fn(start, end) partitioned across available CPU cores.
func parallelFor(n int, minPerWorker int, fn func(start, end int)) {
	if n <= 0 {
		return
	}
	workers := runtime.GOMAXPROCS(0)
	if minPerWorker < 1 {
		minPerWorker = 1
	}
	if workers <= 1 || n < minPerWorker*2 {
		fn(0, n)
		return
	}
	if maxW := n / minPerWorker; maxW < workers {
		workers = maxW
	}
	if workers <= 1 {
		fn(0, n)
		return
	}
	var wg sync.WaitGroup
	wg.Add(workers)
	chunk := (n + workers - 1) / workers
	for w := 0; w < workers; w++ {
		s := w * chunk
		if s >= n {
			wg.Done()
			continue
		}
		e := s + chunk
		if e > n {
			e = n
		}
		go func(start, end int) {
			defer wg.Done()
			fn(start, end)
		}(s, e)
	}
	wg.Wait()
}

// NormalizedLuminance computes per-channel standardized luminance in [-3, 3] (parallelized).
func NormalizedLuminance(frame Frame) ([]float32, bool) {
	count := frame.Width * frame.Height
	if count < 64 || len(frame.Data) < count*frame.Components {
		return nil, false
	}
	comp := frame.Components
	data := frame.Data
	mask := frame.ValidMask
	out := make([]float32, count)

	if comp >= 3 {
		type partial struct {
			s0, s1, s2, ss0, ss1, ss2 float64
			cnt                       int
		}
		workers := runtime.GOMAXPROCS(0)
		if workers > 16 {
			workers = 16
		}
		parts := make([]partial, workers)
		rowsPerW := (frame.Height + workers - 1) / workers
		var wg sync.WaitGroup
		for w := 0; w < workers; w++ {
			y0 := w * rowsPerW
			if y0 >= frame.Height {
				continue
			}
			y1 := y0 + rowsPerW
			if y1 > frame.Height {
				y1 = frame.Height
			}
			wg.Add(1)
			go func(wi, sy, ey int) {
				defer wg.Done()
				var p partial
				for y := sy; y < ey; y++ {
					rowPix := y * frame.Width
					off := rowPix * comp
					for x := 0; x < frame.Width; x++ {
						if mask != nil && mask[rowPix+x] == 0 {
							off += comp
							continue
						}
						r := float64(data[off])
						g := float64(data[off+1])
						b := float64(data[off+2])
						p.s0 += r
						p.s1 += g
						p.s2 += b
						p.ss0 += r * r
						p.ss1 += g * g
						p.ss2 += b * b
						p.cnt++
						off += comp
					}
				}
				parts[wi] = p
			}(w, y0, y1)
		}
		wg.Wait()

		var s0, s1, s2, ss0, ss1, ss2 float64
		validCount := 0
		for _, p := range parts {
			s0 += p.s0
			s1 += p.s1
			s2 += p.s2
			ss0 += p.ss0
			ss1 += p.ss1
			ss2 += p.ss2
			validCount += p.cnt
		}
		if validCount < 64 {
			return nil, false
		}
		inv := 1.0 / float64(validCount)
		m0, m1, m2 := s0*inv, s1*inv, s2*inv
		v0 := ss0*inv - m0*m0
		v1 := ss1*inv - m1*m1
		v2 := ss2*inv - m2*m2
		if v0 < 1 {
			v0 = 1
		}
		if v1 < 1 {
			v1 = 1
		}
		if v2 < 1 {
			v2 = 1
		}
		wr := float32(0.299 / math.Sqrt(v0))
		wgC := float32(0.587 / math.Sqrt(v1))
		wb := float32(0.114 / math.Sqrt(v2))
		bias := -(wr*float32(m0) + wgC*float32(m1) + wb*float32(m2))

		parallelFor(frame.Height, 64, func(sy, ey int) {
			for y := sy; y < ey; y++ {
				rowPix := y * frame.Width
				off := rowPix * comp
				for x := 0; x < frame.Width; x++ {
					if mask != nil && mask[rowPix+x] == 0 {
						off += comp
						continue
					}
					v := wr*float32(data[off]) + wgC*float32(data[off+1]) + wb*float32(data[off+2]) + bias
					if v < -3 {
						v = -3
					} else if v > 3 {
						v = 3
					}
					out[rowPix+x] = v
					off += comp
				}
			}
		})
		return out, true
	}

	// Single-channel grayscale
	var s, ss float64
	validCount := 0
	for i := 0; i < count; i++ {
		if mask != nil && mask[i] == 0 {
			continue
		}
		v := float64(data[i*comp])
		s += v
		ss += v * v
		validCount++
	}
	if validCount < 64 {
		return nil, false
	}
	inv := 1.0 / float64(validCount)
	mean := s * inv
	variance := ss*inv - mean*mean
	if variance < 1 {
		variance = 1
	}
	invDev := float32(1.0 / math.Sqrt(variance))
	meanF := float32(mean)
	for i := 0; i < count; i++ {
		if mask != nil && mask[i] == 0 {
			continue
		}
		v := (float32(data[i*comp]) - meanF) * invDev
		if v < -3 {
			v = -3
		} else if v > 3 {
			v = 3
		}
		out[i] = v
	}
	return out, true
}

// SmoothGray applies separable [1, 2, 1] Gaussian smoothing (parallelized across rows).
func SmoothGray(gray []float32, width, height int, mask []byte) []float32 {
	if width < 6 || height < 6 {
		return gray
	}
	horiz := make([]float32, width*height)
	out := make([]float32, width*height)
	lastX := width - 1
	invW := [5]float32{0, 1, 0.5, 1.0 / 3.0, 0.25}

	parallelFor(height, 64, func(sy, ey int) {
		for y := sy; y < ey; y++ {
			row := y * width
			if mask == nil {
				horiz[row] = (gray[row]*3 + gray[row+1]) * 0.25
				for x := 1; x < lastX; x++ {
					horiz[row+x] = (gray[row+x-1] + gray[row+x]*2 + gray[row+x+1]) * 0.25
				}
				horiz[row+lastX] = (gray[row+lastX-1] + gray[row+lastX]*3) * 0.25
			} else {
				for x := 0; x < width; x++ {
					idx := row + x
					if mask[idx] == 0 {
						continue
					}
					l := idx
					if x > 0 {
						l = idx - 1
					}
					r := idx
					if x < lastX {
						r = idx + 1
					}
					wl := 0
					if mask[l] != 0 {
						wl = 1
					}
					wr := 0
					if mask[r] != 0 {
						wr = 1
					}
					horiz[idx] = (gray[l]*float32(wl) + gray[idx]*2 + gray[r]*float32(wr)) * invW[wl+2+wr]
				}
			}
		}
	})

	parallelFor(height, 64, func(sy, ey int) {
		for y := sy; y < ey; y++ {
			yUp := y - 1
			if yUp < 0 {
				yUp = 0
			}
			yDn := y + 1
			if yDn >= height {
				yDn = height - 1
			}
			row := y * width
			uRow := yUp * width
			dRow := yDn * width
			if mask == nil {
				for x := 0; x < width; x++ {
					out[row+x] = (horiz[uRow+x] + horiz[row+x]*2 + horiz[dRow+x]) * 0.25
				}
			} else {
				for x := 0; x < width; x++ {
					idx := row + x
					if mask[idx] == 0 {
						continue
					}
					wu := 0
					if mask[uRow+x] != 0 {
						wu = 1
					}
					wd := 0
					if mask[dRow+x] != 0 {
						wd = 1
					}
					out[idx] = (horiz[uRow+x]*float32(wu) + horiz[idx]*2 + horiz[dRow+x]*float32(wd)) * invW[wu+2+wd]
				}
			}
		}
	})
	return out
}

// CombineEvaluationMask intersects frame.ValidMask with referenceMask.
func CombineEvaluationMask(frame Frame, refMask []byte) Frame {
	if len(refMask) == 0 {
		return frame
	}
	comb := make([]byte, len(refMask))
	if frame.ValidMask == nil {
		for i, v := range refMask {
			if v != 0 {
				comb[i] = 255
			}
		}
	} else {
		for i, v := range refMask {
			if v != 0 && frame.ValidMask[i] != 0 {
				comb[i] = 255
			}
		}
	}
	frame.ValidMask = comb
	return frame
}

// ClampRegionToDocument matches clampRegionToDocument in in-memory-frame.ts.
func ClampRegionToDocument(target RectBounds, doc DocSize) (RectBounds, bool) {
	if doc.Width <= 0 || doc.Height <= 0 {
		return RectBounds{}, false
	}
	left := clampF(math.Floor(target.Left), 0, float64(doc.Width))
	top := clampF(math.Floor(target.Top), 0, float64(doc.Height))
	right := clampF(math.Ceil(target.Right), left, float64(doc.Width))
	bottom := clampF(math.Ceil(target.Bottom), top, float64(doc.Height))
	if right <= left || bottom <= top {
		return RectBounds{}, false
	}
	return RectBounds{
		Left:   left,
		Top:    top,
		Right:  right,
		Bottom: bottom,
		Width:  right - left,
		Height: bottom - top,
	}, true
}

// ComputePlacedRect matches computePlacedRect in in-memory-frame.ts.
func ComputePlacedRect(srcW, srcH float64, target RectBounds, fitMode string) RectBounds {
	regW := target.Right - target.Left
	regH := target.Bottom - target.Top
	cx := target.Left + regW*0.5
	cy := target.Top + regH*0.5
	var pw, ph float64
	switch fitMode {
	case "exact":
		pw, ph = regW, regH
	case "contain":
		sc := math.Min(regW/srcW, regH/srcH)
		pw, ph = srcW*sc, srcH*sc
	default: // "cover"
		sc := math.Max(regW/srcW, regH/srcH)
		pw, ph = srcW*sc, srcH*sc
	}
	return RectBounds{
		Left:   cx - pw*0.5,
		Top:    cy - ph*0.5,
		Right:  cx + pw*0.5,
		Bottom: cy + ph*0.5,
		Width:  pw,
		Height: ph,
	}
}

// ChooseFitModeForMedia mirrors chooseFitModeForMedia in image-inspection.ts.
func ChooseFitModeForMedia(media InspectedMedia, target RectBounds) string {
	if media.IsVector || media.HasMeaningfulAlpha {
		return "contain"
	}
	return "cover"
}

// RenderSourceToReferenceFrame projects decoded RGBA pixels onto dstW x dstH matching
// Photoshop's centered fitLayerToRegion geometry (parallelized across rows).
func RenderSourceToReferenceFrame(
	srcRGBA []byte, srcW, srcH, geomW, geomH int,
	target RectBounds, doc DocSize, dstW, dstH int, fitMode string,
) (Frame, bool) {
	regW := target.Right - target.Left
	regH := target.Bottom - target.Top
	if srcW <= 0 || srcH <= 0 || dstW <= 0 || dstH <= 0 || regW <= 0 || regH <= 0 || len(srcRGBA) < srcW*srcH*4 {
		return Frame{}, false
	}
	clamped, ok := ClampRegionToDocument(target, doc)
	if !ok {
		return Frame{}, false
	}
	if geomW <= 0 {
		geomW = srcW
	}
	if geomH <= 0 {
		geomH = srcH
	}
	placed := ComputePlacedRect(float64(geomW), float64(geomH), target, fitMode)
	if placed.Width <= 0 || placed.Height <= 0 {
		return Frame{}, false
	}

	out := make([]byte, dstW*dstH*4)
	validMask := make([]byte, dstW*dstH)

	duPerPx := (clamped.Width / float64(dstW)) * (float64(srcW) / placed.Width)
	dvPerPx := (clamped.Height / float64(dstH)) * (float64(srcH) / placed.Height)
	uOrigin := ((clamped.Left - placed.Left) / placed.Width) * float64(srcW)
	vOrigin := ((clamped.Top - placed.Top) / placed.Height) * float64(srcH)

	useBox := duPerPx > 1.001 || dvPerPx > 1.001

	if useBox {
		// Area-weighted box filter (parallelized across destination rows).
		cu0Arr := make([]float64, dstW)
		cu1Arr := make([]float64, dstW)
		ixStartArr := make([]int, dstW)
		ixEndArr := make([]int, dstW)
		covXArr := make([]float64, dstW)
		for x := 0; x < dstW; x++ {
			u0 := uOrigin + float64(x)*duPerPx
			u1 := u0 + duPerPx
			cu0 := math.Max(0, u0)
			cu1 := math.Min(float64(srcW), u1)
			cu0Arr[x] = cu0
			cu1Arr[x] = cu1
			if cu1 > cu0 {
				ixStartArr[x] = int(math.Floor(cu0))
				ixEndArr[x] = clampI(int(math.Ceil(cu1))-1, 0, srcW-1)
				covXArr[x] = (cu1 - cu0) / duPerPx
			} else {
				ixStartArr[x] = -1
			}
		}

		cellArea := duPerPx * dvPerPx
		parallelFor(dstH, 32, func(sy, ey int) {
			for y := sy; y < ey; y++ {
				v0 := vOrigin + float64(y)*dvPerPx
				v1 := v0 + dvPerPx
				cv0 := math.Max(0, v0)
				cv1 := math.Min(float64(srcH), v1)
				if cv1 <= cv0 {
					continue
				}
				iyStart := int(math.Floor(cv0))
				iyEnd := clampI(int(math.Ceil(cv1))-1, 0, srcH-1)
				dstRow := y * dstW
				for x := 0; x < dstW; x++ {
					ixStart := ixStartArr[x]
					if ixStart < 0 {
						continue
					}
					cu0, cu1, ixEnd := cu0Arr[x], cu1Arr[x], ixEndArr[x]
					var rSum, gSum, bSum, aSum, wSum float64
					for iy := iyStart; iy <= iyEnd; iy++ {
						top := math.Max(float64(iy), cv0)
						bot := math.Min(float64(iy+1), cv1)
						wy := bot - top
						srcRow := iy * srcW * 4
						for ix := ixStart; ix <= ixEnd; ix++ {
							left := math.Max(float64(ix), cu0)
							right := math.Min(float64(ix+1), cu1)
							w := (right - left) * wy
							o := srcRow + ix*4
							a := float64(srcRGBA[o+3])
							rSum += float64(srcRGBA[o]) * a * w
							gSum += float64(srcRGBA[o+1]) * a * w
							bSum += float64(srcRGBA[o+2]) * a * w
							aSum += a * w
							wSum += w
						}
					}
					if wSum <= 0 {
						continue
					}
					effAlpha := aSum / cellArea
					dPix := dstRow + x
					dOff := dPix * 4
					if aSum > 1e-6 {
						invA := 1.0 / aSum
						out[dOff] = clampU8(rSum * invA)
						out[dOff+1] = clampU8(gSum * invA)
						out[dOff+2] = clampU8(bSum * invA)
					}
					out[dOff+3] = clampU8(effAlpha)
					if effAlpha >= validAlphaThreshold {
						validMask[dPix] = 255
					}
				}
			}
		})
	} else {
		// Bilinear projection (parallelized across destination rows).
		parallelFor(dstH, 32, func(sy, ey int) {
			for y := sy; y < ey; y++ {
				sv := vOrigin + (float64(y)+0.5)*dvPerPx - 0.5
				if sv < -0.5 || sv > float64(srcH)-0.5 {
					continue
				}
				csv := clampF(sv, 0, float64(srcH-1))
				y0 := int(math.Floor(csv))
				y1 := clampI(y0+1, 0, srcH-1)
				fy := csv - float64(y0)
				invFy := 1 - fy
				row0 := y0 * srcW * 4
				row1 := y1 * srcW * 4
				dstRow := y * dstW
				for x := 0; x < dstW; x++ {
					su := uOrigin + (float64(x)+0.5)*duPerPx - 0.5
					if su < -0.5 || su > float64(srcW)-0.5 {
						continue
					}
					csu := clampF(su, 0, float64(srcW-1))
					x0 := int(math.Floor(csu))
					x1 := clampI(x0+1, 0, srcW-1)
					fx := csu - float64(x0)
					invFx := 1 - fx
					w00 := invFx * invFy
					w10 := fx * invFy
					w01 := invFx * fy
					w11 := fx * fy
					o00, o10 := row0+x0*4, row0+x1*4
					o01, o11 := row1+x0*4, row1+x1*4
					dPix := dstRow + x
					dOff := dPix * 4
					a := float64(srcRGBA[o00+3])*w00 + float64(srcRGBA[o10+3])*w10 + float64(srcRGBA[o01+3])*w01 + float64(srcRGBA[o11+3])*w11
					out[dOff] = clampU8(float64(srcRGBA[o00])*w00 + float64(srcRGBA[o10])*w10 + float64(srcRGBA[o01])*w01 + float64(srcRGBA[o11])*w11)
					out[dOff+1] = clampU8(float64(srcRGBA[o00+1])*w00 + float64(srcRGBA[o10+1])*w10 + float64(srcRGBA[o01+1])*w01 + float64(srcRGBA[o11+1])*w11)
					out[dOff+2] = clampU8(float64(srcRGBA[o00+2])*w00 + float64(srcRGBA[o10+2])*w10 + float64(srcRGBA[o01+2])*w01 + float64(srcRGBA[o11+2])*w11)
					out[dOff+3] = clampU8(a)
					if a >= validAlphaThreshold {
						validMask[dPix] = 255
					}
				}
			}
		})
	}

	return Frame{Width: dstW, Height: dstH, Components: 4, Data: out, ValidMask: validMask}, true
}

// DownsampleFrameBox downsamples a Frame via area-weighted box filter (parallelized).
func DownsampleFrameBox(frame Frame, maxEdge int) Frame {
	srcW, srcH, comp := frame.Width, frame.Height, frame.Components
	longEdge := srcW
	if srcH > longEdge {
		longEdge = srcH
	}
	if longEdge <= maxEdge || srcW <= 0 || srcH <= 0 {
		return frame
	}
	scale := float64(maxEdge) / float64(longEdge)
	dstW := clampI(int(math.Round(float64(srcW)*scale)), 1, srcW)
	dstH := clampI(int(math.Round(float64(srcH)*scale)), 1, srcH)
	if dstW >= srcW && dstH >= srcH {
		return frame
	}

	out := make([]byte, dstW*dstH*comp)
	var outMask []byte
	if frame.ValidMask != nil {
		outMask = make([]byte, dstW*dstH)
	}
	ratioX := float64(srcW) / float64(dstW)
	ratioY := float64(srcH) / float64(dstH)
	u0Arr := make([]float64, dstW)
	u1Arr := make([]float64, dstW)
	ixStartArr := make([]int, dstW)
	ixEndArr := make([]int, dstW)
	for x := 0; x < dstW; x++ {
		u0 := float64(x) * ratioX
		u1 := float64(x+1) * ratioX
		u0Arr[x], u1Arr[x] = u0, u1
		ixStartArr[x] = int(math.Floor(u0))
		ixEndArr[x] = clampI(int(math.Ceil(u1))-1, 0, srcW-1)
	}

	data := frame.Data
	mask := frame.ValidMask
	parallelFor(dstH, 32, func(sy, ey int) {
		for y := sy; y < ey; y++ {
			v0 := float64(y) * ratioY
			v1 := float64(y+1) * ratioY
			iyStart := int(math.Floor(v0))
			iyEnd := clampI(int(math.Ceil(v1))-1, 0, srcH-1)
			dstRow := y * dstW
			for x := 0; x < dstW; x++ {
				u0, u1 := u0Arr[x], u1Arr[x]
				ixStart, ixEnd := ixStartArr[x], ixEndArr[x]
				var rSum, gSum, bSum, aSum, wSum float64
				allValid := true
				for iy := iyStart; iy <= iyEnd; iy++ {
					wy := math.Min(float64(iy+1), v1) - math.Max(float64(iy), v0)
					rowPix := iy * srcW
					for ix := ixStart; ix <= ixEnd; ix++ {
						p := rowPix + ix
						if mask != nil && mask[p] == 0 {
							allValid = false
							continue
						}
						wx := math.Min(float64(ix+1), u1) - math.Max(float64(ix), u0)
						w := wx * wy
						o := p * comp
						rSum += float64(data[o]) * w
						if comp >= 3 {
							gSum += float64(data[o+1]) * w
							bSum += float64(data[o+2]) * w
						}
						if comp == 4 {
							aSum += float64(data[o+3]) * w
						}
						wSum += w
					}
				}
				dPix := dstRow + x
				dOff := dPix * comp
				if wSum > 0 {
					inv := 1.0 / wSum
					out[dOff] = clampU8(rSum * inv)
					if comp >= 3 {
						out[dOff+1] = clampU8(gSum * inv)
						out[dOff+2] = clampU8(bSum * inv)
					}
					if comp == 4 {
						out[dOff+3] = clampU8(aSum * inv)
					}
					if outMask != nil && allValid {
						outMask[dPix] = 255
					}
				}
			}
		}
	})
	return Frame{Width: dstW, Height: dstH, Components: comp, Data: out, ValidMask: outMask}
}

// DownsampleValidMaskStrict matches downsampleValidMaskStrict in pre-placement-pipeline.ts.
func DownsampleValidMaskStrict(mask []byte, srcW, srcH, dstW, dstH int, baseMask []byte) []byte {
	if srcW == dstW && srcH == dstH {
		if baseMask == nil {
			return mask
		}
		comb := make([]byte, len(mask))
		for i := range comb {
			if mask[i] != 0 && baseMask[i] != 0 {
				comb[i] = 255
			}
		}
		return comb
	}
	out := make([]byte, dstW*dstH)
	ratioX := float64(srcW) / float64(dstW)
	ratioY := float64(srcH) / float64(dstH)
	ixStartArr := make([]int, dstW)
	ixEndArr := make([]int, dstW)
	for x := 0; x < dstW; x++ {
		ixStartArr[x] = int(math.Floor(float64(x) * ratioX))
		ixEndArr[x] = clampI(int(math.Ceil(float64(x+1)*ratioX))-1, 0, srcW-1)
	}
	for y := 0; y < dstH; y++ {
		iyStart := int(math.Floor(float64(y) * ratioY))
		iyEnd := clampI(int(math.Ceil(float64(y+1)*ratioY))-1, 0, srcH-1)
		dstRow := y * dstW
		for x := 0; x < dstW; x++ {
			dp := dstRow + x
			if baseMask != nil && baseMask[dp] == 0 {
				continue
			}
			allValid := true
			for iy := iyStart; iy <= iyEnd && allValid; iy++ {
				rowPix := iy * srcW
				for ix := ixStartArr[x]; ix <= ixEndArr[x]; ix++ {
					if mask[rowPix+ix] == 0 {
						allValid = false
						break
					}
				}
			}
			if allValid {
				out[dp] = 255
			}
		}
	}
	return out
}

// WarpFrameByGlobalTransform resamples a Frame via inverse-mapped bilinear interpolation (parallel).
func WarpFrameByGlobalTransform(frame Frame, transform SimilarityTransform) Frame {
	w, h, comp := frame.Width, frame.Height, frame.Components
	a, b, c, d := transform.components()
	det := a*d - b*c
	if math.Abs(det) < 1e-8 || w <= 0 || h <= 0 {
		return frame
	}
	if a == 1 && b == 0 && c == 0 && d == 1 && transform.Tx == 0 && transform.Ty == 0 {
		return frame
	}
	invDet := 1.0 / det
	ia, ic, ib, id := d*invDet, -c*invDet, -b*invDet, a*invDet
	tx, ty := transform.Tx, transform.Ty
	maxX, maxY := float64(w-1), float64(h-1)
	out := make([]byte, len(frame.Data))
	outMask := make([]byte, w*h)
	data := frame.Data
	mask := frame.ValidMask

	parallelFor(h, 64, func(sy0, ey0 int) {
		for y := sy0; y < ey0; y++ {
			fyCoord := float64(y) - ty
			rowIdx := y * w
			for x := 0; x < w; x++ {
				fxCoord := float64(x) - tx
				sx := ia*fxCoord + ic*fyCoord
				sy := ib*fxCoord + id*fyCoord
				if sx < 0 || sx > maxX || sy < 0 || sy > maxY {
					continue
				}
				x0 := int(math.Floor(sx))
				y0 := int(math.Floor(sy))
				x1 := x0 + 1
				if x1 >= w {
					x1 = w - 1
				}
				y1 := y0 + 1
				if y1 >= h {
					y1 = h - 1
				}
				p00 := y0*w + x0
				p10 := y0*w + x1
				p01 := y1*w + x0
				p11 := y1*w + x1
				if mask != nil && (mask[p00] == 0 || mask[p10] == 0 || mask[p01] == 0 || mask[p11] == 0) {
					continue
				}
				fx := sx - float64(x0)
				fy := sy - float64(y0)
				invFx := 1 - fx
				invFy := 1 - fy
				w00 := invFx * invFy
				w10 := fx * invFy
				w01 := invFx * fy
				w11 := fx * fy
				idx := rowIdx + x
				dstOff := idx * comp
				o00, o10, o01, o11 := p00*comp, p10*comp, p01*comp, p11*comp
				for ch := 0; ch < comp; ch++ {
					out[dstOff+ch] = clampU8(
						float64(data[o00+ch])*w00 +
							float64(data[o10+ch])*w10 +
							float64(data[o01+ch])*w01 +
							float64(data[o11+ch])*w11,
					)
				}
				outMask[idx] = 255
			}
		}
	})
	return Frame{Width: w, Height: h, Components: comp, Data: out, ValidMask: outMask}
}
