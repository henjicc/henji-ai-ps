package exthost

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/henjicc/henji-ai-ps/installer/internal/companion"
)

// CompanionRunner adapts exthost.Manager to companion.ExtensionRunner so companion.HostService
// can execute extensions in isolated engines without creating an import cycle.
type CompanionRunner struct {
	mgr    *Manager
	extDir string
}

var _ companion.ExtensionRunner = (*CompanionRunner)(nil)

// NewCompanionRunner creates a companion.ExtensionRunner backed by mgr and extDir.
func NewCompanionRunner(mgr *Manager, extDir string) *CompanionRunner {
	return &CompanionRunner{
		mgr:    mgr,
		extDir: extDir,
	}
}

func toExtensionSpec(spec companion.ExtSpecSnapshot) ExtensionSpec {
	return ExtensionSpec{
		ID:            spec.ID,
		Version:       spec.Version,
		Manifest:      spec.Manifest,
		Code:          spec.Code,
		Config:        spec.Config,
		HasWebSession: spec.HasWebSession,
		Enabled:       spec.Enabled,
	}
}

func fromExthostModels(src []ModelContrib) []companion.ExtModelContrib {
	if len(src) == 0 {
		return nil
	}
	out := make([]companion.ExtModelContrib, 0, len(src))
	for _, m := range src {
		out = append(out, companion.ExtModelContrib{
			ID:                m.ID,
			Name:              m.Name,
			Kind:              m.Kind,
			DefaultHidden:     m.DefaultHidden,
			Capabilities:      m.Capabilities,
			SupportedRatios:   m.SupportedRatios,
			ResolutionOptions: m.ResolutionOptions,
			QualityOptions:    m.QualityOptions,
			DefaultParams:     m.DefaultParams,
			Controls:          m.Controls,
		})
	}
	return out
}

func toExthostModelsFromCompanion(src []companion.ExtModelContrib) []ModelContrib {
	if len(src) == 0 {
		return nil
	}
	out := make([]ModelContrib, 0, len(src))
	for _, m := range src {
		out = append(out, ModelContrib{
			ID:                m.ID,
			Name:              m.Name,
			Kind:              m.Kind,
			DefaultHidden:     m.DefaultHidden,
			Capabilities:      m.Capabilities,
			SupportedRatios:   m.SupportedRatios,
			ResolutionOptions: m.ResolutionOptions,
			QualityOptions:    m.QualityOptions,
			DefaultParams:     m.DefaultParams,
			Controls:          m.Controls,
		})
	}
	return out
}

func (r *CompanionRunner) Invoke(
	ctx context.Context,
	spec companion.ExtSpecSnapshot,
	fnNames []string,
	argsJSON json.RawMessage,
) (json.RawMessage, error) {
	if r == nil || r.mgr == nil {
		return nil, errors.New("exthost: manager is nil")
	}
	return r.mgr.InvokeAny(ctx, toExtensionSpec(spec), fnNames, argsJSON)
}

func (r *CompanionRunner) ReadModelCache(extID string) (*companion.ExtModelCacheSnapshot, error) {
	if r == nil || r.extDir == "" {
		return nil, nil
	}
	cache, err := ReadModelCache(r.extDir, extID)
	if err != nil || cache == nil {
		return nil, err
	}
	return &companion.ExtModelCacheSnapshot{
		ExtVersion: cache.ExtVersion,
		FetchedAt:  cache.FetchedAt,
		Models:     fromExthostModels(cache.Models),
	}, nil
}

func (r *CompanionRunner) MergeModels(staticModels, dynamicModels []companion.ExtModelContrib) []companion.ExtModelContrib {
	merged := MergeModels(
		toExthostModelsFromCompanion(staticModels),
		toExthostModelsFromCompanion(dynamicModels),
	)
	return fromExthostModels(merged)
}

func (r *CompanionRunner) RefreshModels(
	ctx context.Context,
	spec companion.ExtSpecSnapshot,
) (*companion.ExtModelCacheSnapshot, error) {
	if r == nil || r.mgr == nil {
		return nil, errors.New("exthost: manager is nil")
	}
	cache, err := r.mgr.RefreshModels(ctx, toExtensionSpec(spec))
	if err != nil || cache == nil {
		return nil, err
	}
	return &companion.ExtModelCacheSnapshot{
		ExtVersion: cache.ExtVersion,
		FetchedAt:  cache.FetchedAt,
		Models:     fromExthostModels(cache.Models),
	}, nil
}

func (r *CompanionRunner) DeleteModelCache(extID string) error {
	if r == nil || r.extDir == "" {
		return nil
	}
	return DeleteModelCache(r.extDir, extID)
}

func (r *CompanionRunner) Evict(extID string) {
	if r != nil && r.mgr != nil {
		r.mgr.Evict(extID)
	}
}

func (r *CompanionRunner) Close() error {
	if r != nil && r.mgr != nil {
		return r.mgr.Close()
	}
	return nil
}
