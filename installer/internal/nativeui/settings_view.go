package nativeui

import (
	"context"
	"fmt"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

const settingsAutoSaveDebounce = 350 * time.Millisecond

// SettingsController holds persistent UI state for Settings (General / Defaults / Providers / ComfyUI).
type SettingsController struct {
	Unified           *ui.Signal[*UnifiedSettingsState]
	ProviderSearch    *ui.Signal[string]
	CollapsedGroups   *ui.Signal[map[string]bool]
	DetailSubTab      *ui.Signal[string] // "image" | "llm"
	DetailModelSearch *ui.Signal[string]
	OtherModelsOpen   *ui.Signal[bool]
	APIKeyDraft       *ui.Signal[string]
	BaseURLDraft      *ui.Signal[string]
	CustomModelDraft  *ui.Signal[string]
	FetchingModels    *ui.Signal[bool]
	DetailFeedback    *ui.Signal[string]
	DetailFeedbackErr *ui.Signal[bool]

	// ComfyUI Detail
	ComfyURLDraft     *ui.Signal[string]
	ComfyTokenDraft   *ui.Signal[string]
	ComfyBusy         *ui.Signal[bool]
	ComfyFeedback     *ui.Signal[string]
	ComfyFeedbackErr  *ui.Signal[bool]
	ComfyPreflightID  *ui.Signal[string]
	ComfyPreflightRes *ui.Signal[*ComfyPreflightResult]
	ComfyOverrides    *ui.Signal[map[string]string]

	// RunningHub Detail
	RunningHubState       *ui.Signal[*RunningHubState]
	RunningHubSite        *ui.Signal[string]
	RunningHubKeyDraft    *ui.Signal[string]
	RunningHubInputDraft  *ui.Signal[string]
	RunningHubAdding      *ui.Signal[bool]
	RunningHubRefreshing  *ui.Signal[bool]
	RunningHubBalanceBusy *ui.Signal[bool]
	RunningHubBalance     *ui.Signal[*RunningHubBalance]
	RunningHubBalanceErr  *ui.Signal[string]
	RunningHubFeedback    *ui.Signal[string]
	RunningHubFeedbackErr *ui.Signal[bool]

	// General tab
	NewRatioDraft     *ui.Signal[string]
	CheckingUpdate    *ui.Signal[bool]
	CopyingDiag       *ui.Signal[bool]
	UpdateFeedback    *ui.Signal[string]
	UpdateFeedbackErr *ui.Signal[bool]

	lastLoadedNonce int
	lastDetailProv  string

	autoSaveMu          sync.Mutex
	debounceDelay       time.Duration
	savedAPIKey         string
	savedBaseURL        string
	savedComfyURL       string
	savedComfyToken     string
	apiKeySeq           uint64
	baseURLSeq          uint64
	comfyURLSeq         uint64
	comfyTokenSeq       uint64
	apiKeyTimer         *time.Timer
	baseURLTimer        *time.Timer
	comfyURLTimer       *time.Timer
	comfyTokenTimer     *time.Timer
	rhLoadedSnap        *HostSnapshot
	rhLoadedNonce       int
	rhCurrentSite       string
	rhSavedKeys         map[string]string
	rhPendingKeys       map[string]string
	rhKeySeqBySite      map[string]uint64
	rhKeyTimer          *time.Timer
	rhKeyTimerSite      string
	rhSiteSeq           uint64
	rhEntriesSeq        uint64
	rhBalanceSeq        uint64
	rhSuppressKeyChange atomic.Bool
}

// NewSettingsController creates a SettingsController.
func NewSettingsController() *SettingsController {
	return &SettingsController{
		Unified:               ui.NewSignalFunc[*UnifiedSettingsState](nil, nil),
		ProviderSearch:        ui.NewSignal(""),
		CollapsedGroups:       ui.NewSignalFunc(map[string]bool{}, nil),
		DetailSubTab:          ui.NewSignal("image"),
		DetailModelSearch:     ui.NewSignal(""),
		OtherModelsOpen:       ui.NewSignal(false),
		APIKeyDraft:           ui.NewSignal(""),
		BaseURLDraft:          ui.NewSignal(""),
		CustomModelDraft:      ui.NewSignal(""),
		FetchingModels:        ui.NewSignal(false),
		DetailFeedback:        ui.NewSignal(""),
		DetailFeedbackErr:     ui.NewSignal(false),
		ComfyURLDraft:         ui.NewSignal(""),
		ComfyTokenDraft:       ui.NewSignal(""),
		ComfyBusy:             ui.NewSignal(false),
		ComfyFeedback:         ui.NewSignal(""),
		ComfyFeedbackErr:      ui.NewSignal(false),
		ComfyPreflightID:      ui.NewSignal(""),
		ComfyPreflightRes:     ui.NewSignalFunc[*ComfyPreflightResult](nil, nil),
		ComfyOverrides:        ui.NewSignalFunc[map[string]string](nil, nil),
		RunningHubState:       ui.NewSignalFunc[*RunningHubState](nil, nil),
		RunningHubSite:        ui.NewSignal(RunningHubSiteCN),
		RunningHubKeyDraft:    ui.NewSignal(""),
		RunningHubInputDraft:  ui.NewSignal(""),
		RunningHubAdding:      ui.NewSignal(false),
		RunningHubRefreshing:  ui.NewSignal(false),
		RunningHubBalanceBusy: ui.NewSignal(false),
		RunningHubBalance:     ui.NewSignalFunc[*RunningHubBalance](nil, nil),
		RunningHubBalanceErr:  ui.NewSignal(""),
		RunningHubFeedback:    ui.NewSignal(""),
		RunningHubFeedbackErr: ui.NewSignal(false),
		NewRatioDraft:         ui.NewSignal(""),
		CheckingUpdate:        ui.NewSignal(false),
		CopyingDiag:           ui.NewSignal(false),
		UpdateFeedback:        ui.NewSignal(""),
		UpdateFeedbackErr:     ui.NewSignal(false),
		debounceDelay:         settingsAutoSaveDebounce,
		rhCurrentSite:         RunningHubSiteCN,
		rhSavedKeys:           map[string]string{},
		rhPendingKeys:         map[string]string{},
		rhKeySeqBySite:        map[string]uint64{},
	}
}

func (sc *SettingsController) autoSaveDelay() time.Duration {
	if sc.debounceDelay > 0 {
		return sc.debounceDelay
	}
	return settingsAutoSaveDebounce
}

func (sc *SettingsController) scheduleSaveAPIKey(a *AppState, provID, val string) {
	if provID == "" {
		return
	}
	sc.autoSaveMu.Lock()
	if sc.apiKeyTimer != nil {
		sc.apiKeyTimer.Stop()
	}
	sc.apiKeySeq++
	seq := sc.apiKeySeq
	delay := sc.autoSaveDelay()
	sc.apiKeyTimer = time.AfterFunc(delay, func() {
		a.PostUI(func() {
			sc.persistAPIKey(a, provID, val, seq)
		})
	})
	sc.autoSaveMu.Unlock()
}

func (sc *SettingsController) flushAPIKey(a *AppState, provID string) {
	if provID == "" {
		return
	}
	sc.autoSaveMu.Lock()
	if sc.apiKeyTimer != nil {
		sc.apiKeyTimer.Stop()
		sc.apiKeyTimer = nil
	}
	sc.apiKeySeq++
	seq := sc.apiKeySeq
	sc.autoSaveMu.Unlock()
	sc.persistAPIKey(a, provID, sc.APIKeyDraft.Peek(), seq)
}

func (sc *SettingsController) persistAPIKey(a *AppState, provID, key string, seq uint64) {
	trimmed := strings.TrimSpace(key)
	sc.autoSaveMu.Lock()
	if seq != sc.apiKeySeq {
		sc.autoSaveMu.Unlock()
		return
	}
	sc.apiKeyTimer = nil
	if trimmed == strings.TrimSpace(sc.savedAPIKey) {
		sc.autoSaveMu.Unlock()
		return
	}
	sc.autoSaveMu.Unlock()

	a.RPC("settings.saveProviderApiKey", map[string]any{"providerId": provID, "value": key}, nil, func(err error) {
		sc.autoSaveMu.Lock()
		isLatest := seq == sc.apiKeySeq && (sc.lastDetailProv == "" || sc.lastDetailProv == provID)
		if err == nil && isLatest {
			sc.savedAPIKey = key
		}
		sc.autoSaveMu.Unlock()
		if err == nil {
			sc.reloadUnified(a)
		}
		if !isLatest {
			return
		}
		if err != nil {
			sc.DetailFeedback.Set(a.T("error_save_failed"))
			sc.DetailFeedbackErr.Set(true)
		} else {
			sc.DetailFeedback.Set("")
			sc.DetailFeedbackErr.Set(false)
		}
	})
}

func (sc *SettingsController) scheduleSaveBaseURL(a *AppState, provID, val string) {
	if provID == "" {
		return
	}
	sc.autoSaveMu.Lock()
	if sc.baseURLTimer != nil {
		sc.baseURLTimer.Stop()
	}
	sc.baseURLSeq++
	seq := sc.baseURLSeq
	delay := sc.autoSaveDelay()
	sc.baseURLTimer = time.AfterFunc(delay, func() {
		a.PostUI(func() {
			sc.persistBaseURL(a, provID, val, seq)
		})
	})
	sc.autoSaveMu.Unlock()
}

func (sc *SettingsController) flushBaseURL(a *AppState, provID string) {
	if provID == "" {
		return
	}
	sc.autoSaveMu.Lock()
	if sc.baseURLTimer != nil {
		sc.baseURLTimer.Stop()
		sc.baseURLTimer = nil
	}
	sc.baseURLSeq++
	seq := sc.baseURLSeq
	sc.autoSaveMu.Unlock()
	sc.persistBaseURL(a, provID, sc.BaseURLDraft.Peek(), seq)
}

func (sc *SettingsController) persistBaseURL(a *AppState, provID, baseURL string, seq uint64) {
	trimmed := strings.TrimSpace(baseURL)
	sc.autoSaveMu.Lock()
	if seq != sc.baseURLSeq {
		sc.autoSaveMu.Unlock()
		return
	}
	sc.baseURLTimer = nil
	if trimmed == strings.TrimSpace(sc.savedBaseURL) {
		sc.autoSaveMu.Unlock()
		return
	}
	sc.autoSaveMu.Unlock()

	a.RPC("settings.saveLlmProviderBaseUrl", map[string]any{"providerId": provID, "baseUrl": baseURL}, nil, func(err error) {
		sc.autoSaveMu.Lock()
		isLatest := seq == sc.baseURLSeq && (sc.lastDetailProv == "" || sc.lastDetailProv == provID)
		if err == nil && isLatest {
			sc.savedBaseURL = baseURL
		}
		sc.autoSaveMu.Unlock()
		if err == nil {
			sc.reloadUnified(a)
		}
		if !isLatest {
			return
		}
		if err != nil {
			sc.DetailFeedback.Set(a.T("error_save_failed"))
			sc.DetailFeedbackErr.Set(true)
		} else {
			sc.DetailFeedback.Set("")
			sc.DetailFeedbackErr.Set(false)
		}
	})
}

func (sc *SettingsController) scheduleSaveComfyURL(a *AppState, val string) {
	sc.autoSaveMu.Lock()
	if sc.comfyURLTimer != nil {
		sc.comfyURLTimer.Stop()
	}
	sc.comfyURLSeq++
	seq := sc.comfyURLSeq
	delay := sc.autoSaveDelay()
	sc.comfyURLTimer = time.AfterFunc(delay, func() {
		a.PostUI(func() {
			sc.persistComfyURL(a, val, seq)
		})
	})
	sc.autoSaveMu.Unlock()
}

func (sc *SettingsController) flushComfyURL(a *AppState) {
	sc.autoSaveMu.Lock()
	if sc.comfyURLTimer != nil {
		sc.comfyURLTimer.Stop()
		sc.comfyURLTimer = nil
	}
	sc.comfyURLSeq++
	seq := sc.comfyURLSeq
	sc.autoSaveMu.Unlock()
	sc.persistComfyURL(a, sc.ComfyURLDraft.Peek(), seq)
}

func (sc *SettingsController) persistComfyURL(a *AppState, url string, seq uint64) {
	trimmed := strings.TrimSpace(url)
	sc.autoSaveMu.Lock()
	if seq != sc.comfyURLSeq {
		sc.autoSaveMu.Unlock()
		return
	}
	sc.comfyURLTimer = nil
	if trimmed == strings.TrimSpace(sc.savedComfyURL) {
		sc.autoSaveMu.Unlock()
		return
	}
	sc.autoSaveMu.Unlock()

	a.RPC("comfy.saveConfig", map[string]any{"baseUrl": url}, nil, func(err error) {
		sc.autoSaveMu.Lock()
		isLatest := seq == sc.comfyURLSeq
		if err == nil && isLatest {
			sc.savedComfyURL = url
		}
		sc.autoSaveMu.Unlock()
		if !isLatest {
			return
		}
		if err != nil {
			sc.ComfyFeedback.Set(err.Error())
			sc.ComfyFeedbackErr.Set(true)
		} else {
			sc.ComfyFeedback.Set("")
			sc.ComfyFeedbackErr.Set(false)
		}
	})
}

func (sc *SettingsController) scheduleSaveComfyToken(a *AppState, val string) {
	sc.autoSaveMu.Lock()
	if sc.comfyTokenTimer != nil {
		sc.comfyTokenTimer.Stop()
	}
	sc.comfyTokenSeq++
	seq := sc.comfyTokenSeq
	delay := sc.autoSaveDelay()
	sc.comfyTokenTimer = time.AfterFunc(delay, func() {
		a.PostUI(func() {
			sc.persistComfyToken(a, val, seq)
		})
	})
	sc.autoSaveMu.Unlock()
}

func (sc *SettingsController) flushComfyToken(a *AppState) {
	sc.autoSaveMu.Lock()
	if sc.comfyTokenTimer != nil {
		sc.comfyTokenTimer.Stop()
		sc.comfyTokenTimer = nil
	}
	sc.comfyTokenSeq++
	seq := sc.comfyTokenSeq
	sc.autoSaveMu.Unlock()
	sc.persistComfyToken(a, sc.ComfyTokenDraft.Peek(), seq)
}

func (sc *SettingsController) persistComfyToken(a *AppState, tok string, seq uint64) {
	trimmed := strings.TrimSpace(tok)
	sc.autoSaveMu.Lock()
	if seq != sc.comfyTokenSeq {
		sc.autoSaveMu.Unlock()
		return
	}
	sc.comfyTokenTimer = nil
	if trimmed == strings.TrimSpace(sc.savedComfyToken) {
		sc.autoSaveMu.Unlock()
		return
	}
	sc.autoSaveMu.Unlock()

	a.RPC("comfy.saveToken", map[string]any{"token": tok}, nil, func(err error) {
		sc.autoSaveMu.Lock()
		isLatest := seq == sc.comfyTokenSeq
		if err == nil && isLatest {
			sc.savedComfyToken = tok
		}
		sc.autoSaveMu.Unlock()
		if !isLatest {
			return
		}
		if err != nil {
			sc.ComfyFeedback.Set(a.T("error_save_failed"))
			sc.ComfyFeedbackErr.Set(true)
		} else {
			sc.ComfyFeedback.Set("")
			sc.ComfyFeedbackErr.Set(false)
		}
	})
}

func (sc *SettingsController) rhActiveSiteLocked() string {
	return NormalizeRunningHubSite(sc.rhCurrentSite)
}

func (sc *SettingsController) rhEffectiveKeyLocked(site string) string {
	norm := NormalizeRunningHubSite(site)
	if sc.rhPendingKeys != nil {
		if v, ok := sc.rhPendingKeys[norm]; ok {
			return v
		}
	}
	if sc.rhSavedKeys != nil {
		return sc.rhSavedKeys[norm]
	}
	return ""
}

func (sc *SettingsController) setRunningHubKeyDraftQuiet(val string) {
	sc.rhSuppressKeyChange.Store(true)
	defer sc.rhSuppressKeyChange.Store(false)
	sc.RunningHubKeyDraft.Set(val)
}

func (sc *SettingsController) scheduleSaveRunningHubKey(a *AppState, val string) {
	if sc.rhSuppressKeyChange.Load() {
		return
	}
	sc.autoSaveMu.Lock()
	site := sc.rhActiveSiteLocked()
	if sc.rhKeyTimer != nil {
		sc.rhKeyTimer.Stop()
	}
	if sc.rhKeySeqBySite == nil {
		sc.rhKeySeqBySite = map[string]uint64{}
	}
	sc.rhKeySeqBySite[site]++
	seq := sc.rhKeySeqBySite[site]
	delay := sc.autoSaveDelay()
	sc.rhKeyTimerSite = site
	sc.rhKeyTimer = time.AfterFunc(delay, func() {
		a.PostUI(func() {
			sc.persistRunningHubKey(a, site, val, seq, nil)
		})
	})
	sc.autoSaveMu.Unlock()
}

func (sc *SettingsController) flushRunningHubKey(a *AppState) {
	sc.autoSaveMu.Lock()
	site := sc.rhActiveSiteLocked()
	if sc.rhKeyTimer != nil {
		sc.rhKeyTimer.Stop()
		sc.rhKeyTimer = nil
		sc.rhKeyTimerSite = ""
	}
	if sc.rhKeySeqBySite == nil {
		sc.rhKeySeqBySite = map[string]uint64{}
	}
	sc.rhKeySeqBySite[site]++
	seq := sc.rhKeySeqBySite[site]
	sc.autoSaveMu.Unlock()
	sc.persistRunningHubKey(a, site, sc.RunningHubKeyDraft.Peek(), seq, nil)
}

func (sc *SettingsController) persistRunningHubKey(a *AppState, site, key string, seq uint64, onDone func(error)) {
	normSite := NormalizeRunningHubSite(site)
	trimmed := strings.TrimSpace(key)
	sc.autoSaveMu.Lock()
	if seq != sc.rhKeySeqBySite[normSite] {
		sc.autoSaveMu.Unlock()
		if onDone != nil {
			onDone(nil)
		}
		return
	}
	if sc.rhKeyTimerSite == normSite {
		sc.rhKeyTimer = nil
		sc.rhKeyTimerSite = ""
	}
	if trimmed == strings.TrimSpace(sc.rhEffectiveKeyLocked(normSite)) {
		sc.autoSaveMu.Unlock()
		if onDone != nil {
			onDone(nil)
		}
		return
	}
	if sc.rhPendingKeys == nil {
		sc.rhPendingKeys = map[string]string{}
	}
	sc.rhPendingKeys[normSite] = key
	siteSeq := sc.rhSiteSeq
	entriesSeq := sc.rhEntriesSeq
	sc.autoSaveMu.Unlock()

	var res RunningHubState
	a.RPC("runninghub.saveKey", map[string]any{"site": normSite, "key": key}, &res, func(err error) {
		sc.autoSaveMu.Lock()
		isLatestForSite := seq == sc.rhKeySeqBySite[normSite]
		isActiveSite := sc.rhActiveSiteLocked() == normSite
		if isLatestForSite {
			delete(sc.rhPendingKeys, normSite)
			if err == nil {
				if sc.rhSavedKeys == nil {
					sc.rhSavedKeys = map[string]string{}
				}
				sc.rhSavedKeys[normSite] = key
			}
		}
		sc.autoSaveMu.Unlock()

		if err == nil {
			sc.applyRunningHubState(res, siteSeq, entriesSeq, map[string]uint64{normSite: seq}, false, false)
			sc.reloadUnified(a)
		}
		if isLatestForSite && isActiveSite {
			if err != nil {
				sc.RunningHubFeedback.Set(a.T("error_save_failed"))
				sc.RunningHubFeedbackErr.Set(true)
			} else {
				sc.RunningHubFeedback.Set("")
				sc.RunningHubFeedbackErr.Set(false)
			}
		}
		if onDone != nil {
			onDone(err)
		}
	})
}

func (sc *SettingsController) switchRunningHubSite(a *AppState, nextSite string) {
	target := NormalizeRunningHubSite(nextSite)
	sc.autoSaveMu.Lock()
	prev := sc.rhActiveSiteLocked()
	if target == prev {
		sc.autoSaveMu.Unlock()
		return
	}
	if sc.rhKeyTimer != nil {
		sc.rhKeyTimer.Stop()
		sc.rhKeyTimer = nil
		sc.rhKeyTimerSite = ""
	}
	prevDraft := sc.RunningHubKeyDraft.Peek()
	if sc.rhKeySeqBySite == nil {
		sc.rhKeySeqBySite = map[string]uint64{}
	}
	sc.rhKeySeqBySite[prev]++
	prevSeq := sc.rhKeySeqBySite[prev]

	sc.rhCurrentSite = target
	sc.rhSiteSeq++
	siteSeq := sc.rhSiteSeq
	entriesSeq := sc.rhEntriesSeq
	sc.rhBalanceSeq++
	targetKey := sc.rhEffectiveKeyLocked(target)
	targetKeySeq := sc.rhKeySeqBySite[target]
	sc.autoSaveMu.Unlock()

	// Switch visible site & draft immediately so any subsequent OnBlur or input event
	// operates on the target site and can never write prevDraft into target.
	sc.RunningHubSite.Set(target)
	sc.setRunningHubKeyDraftQuiet(targetKey)
	sc.RunningHubBalance.Set(nil)
	sc.RunningHubBalanceErr.Set("")
	sc.RunningHubBalanceBusy.Set(false)
	sc.RunningHubFeedback.Set("")
	sc.RunningHubFeedbackErr.Set(false)

	// Flush dirty draft strictly to the previous site before saving the new site.
	sc.persistRunningHubKey(a, prev, prevDraft, prevSeq, nil)

	var res RunningHubState
	a.RPC("runninghub.saveSite", map[string]any{"site": target}, &res, func(err error) {
		if err != nil {
			sc.autoSaveMu.Lock()
			stillCurrent := siteSeq == sc.rhSiteSeq
			sc.autoSaveMu.Unlock()
			if stillCurrent {
				sc.RunningHubFeedback.Set(a.T("error_save_failed"))
				sc.RunningHubFeedbackErr.Set(true)
			}
			return
		}
		sc.applyRunningHubState(res, siteSeq, entriesSeq, map[string]uint64{
			prev:   prevSeq,
			target: targetKeySeq,
		}, true, false)
		sc.reloadUnified(a)
	})
}

func (sc *SettingsController) applyRunningHubState(res RunningHubState, reqSiteSeq, reqEntriesSeq uint64, reqKeySeq map[string]uint64, adoptSite, forceEntries bool) {
	sc.autoSaveMu.Lock()
	if sc.rhSavedKeys == nil {
		sc.rhSavedKeys = map[string]string{}
	}
	if sc.rhKeySeqBySite == nil {
		sc.rhKeySeqBySite = map[string]uint64{}
	}

	siteAdopted := false
	if adoptSite && reqSiteSeq == sc.rhSiteSeq && strings.TrimSpace(res.Site) != "" {
		nextSite := NormalizeRunningHubSite(res.Site)
		if nextSite != sc.rhCurrentSite {
			sc.rhCurrentSite = nextSite
			siteAdopted = true
		}
	}
	activeSite := sc.rhActiveSiteLocked()

	updateSiteKey := func(site, val string) bool {
		if sc.rhKeyTimer != nil && sc.rhKeyTimerSite == site {
			return false
		}
		if sc.rhPendingKeys != nil {
			if _, pending := sc.rhPendingKeys[site]; pending {
				return false
			}
		}
		if reqSeq, hasReq := reqKeySeq[site]; hasReq && sc.rhKeySeqBySite[site] != reqSeq {
			return false
		}
		prevSaved := sc.rhSavedKeys[site]
		sc.rhSavedKeys[site] = val
		return prevSaved != val
	}

	cnChanged := updateSiteKey(RunningHubSiteCN, res.Keys.CN)
	intlChanged := updateSiteKey(RunningHubSiteIntl, res.Keys.Intl)

	activeKey := sc.rhEffectiveKeyLocked(activeSite)
	activeTimer := sc.rhKeyTimer != nil && sc.rhKeyTimerSite == activeSite
	_, activePending := sc.rhPendingKeys[activeSite]
	activeSeqOK := true
	if reqSeq, hasReq := reqKeySeq[activeSite]; hasReq && sc.rhKeySeqBySite[activeSite] != reqSeq {
		activeSeqOK = false
	}

	prevState := sc.RunningHubState.Peek()
	merged := RunningHubState{
		Site: activeSite,
		Keys: RunningHubKeys{
			CN:   sc.rhEffectiveKeyLocked(RunningHubSiteCN),
			Intl: sc.rhEffectiveKeyLocked(RunningHubSiteIntl),
		},
	}
	if forceEntries || reqEntriesSeq == sc.rhEntriesSeq {
		merged.Entries = append([]RunningHubEntry(nil), res.Entries...)
	} else if prevState != nil {
		merged.Entries = append([]RunningHubEntry(nil), prevState.Entries...)
	}
	merged.Message = res.Message
	sc.autoSaveMu.Unlock()

	if prevState == nil || !reflect.DeepEqual(*prevState, merged) {
		cp := merged
		sc.RunningHubState.Set(&cp)
	}
	if siteAdopted || sc.RunningHubSite.Peek() != activeSite {
		sc.RunningHubSite.Set(activeSite)
	}
	shouldSyncDraft := siteAdopted || (activeSite == RunningHubSiteCN && cnChanged) || (activeSite == RunningHubSiteIntl && intlChanged)
	if !activeTimer && !activePending && activeSeqOK && (shouldSyncDraft || (prevState == nil && sc.RunningHubKeyDraft.Peek() == "")) {
		if sc.RunningHubKeyDraft.Peek() != activeKey {
			sc.setRunningHubKeyDraftQuiet(activeKey)
		}
	}
}

func (sc *SettingsController) reloadRunningHubState(a *AppState) {
	sc.autoSaveMu.Lock()
	if sc.rhKeySeqBySite == nil {
		sc.rhKeySeqBySite = map[string]uint64{}
	}
	siteSeq := sc.rhSiteSeq
	entriesSeq := sc.rhEntriesSeq
	reqKeySeq := map[string]uint64{
		RunningHubSiteCN:   sc.rhKeySeqBySite[RunningHubSiteCN],
		RunningHubSiteIntl: sc.rhKeySeqBySite[RunningHubSiteIntl],
	}
	sc.autoSaveMu.Unlock()

	var res RunningHubState
	a.RPC("runninghub.getState", nil, &res, func(err error) {
		if err != nil {
			// Gracefully tolerate missing TS RPC handler (when TS side is not yet merged).
			return
		}
		sc.applyRunningHubState(res, siteSeq, entriesSeq, reqKeySeq, true, false)
	})
}

func (sc *SettingsController) refreshRunningHubBalance(a *AppState) {
	if sc.RunningHubBalanceBusy.Peek() {
		return
	}
	sc.autoSaveMu.Lock()
	site := sc.rhActiveSiteLocked()
	sc.rhBalanceSeq++
	balSeq := sc.rhBalanceSeq
	draft := sc.RunningHubKeyDraft.Peek()
	dirty := strings.TrimSpace(draft) != strings.TrimSpace(sc.rhEffectiveKeyLocked(site))
	var keySeq uint64
	if dirty {
		if sc.rhKeyTimer != nil {
			sc.rhKeyTimer.Stop()
			sc.rhKeyTimer = nil
			sc.rhKeyTimerSite = ""
		}
		if sc.rhKeySeqBySite == nil {
			sc.rhKeySeqBySite = map[string]uint64{}
		}
		sc.rhKeySeqBySite[site]++
		keySeq = sc.rhKeySeqBySite[site]
	}
	sc.autoSaveMu.Unlock()

	sc.RunningHubBalanceBusy.Set(true)
	sc.RunningHubBalanceErr.Set("")

	fetch := func() {
		var bal RunningHubBalance
		a.RPC("runninghub.getBalance", nil, &bal, func(err error) {
			sc.autoSaveMu.Lock()
			stillLatest := balSeq == sc.rhBalanceSeq
			sc.autoSaveMu.Unlock()
			if !stillLatest {
				return
			}
			sc.RunningHubBalanceBusy.Set(false)
			if err != nil {
				sc.RunningHubBalance.Set(nil)
				sc.RunningHubBalanceErr.Set(err.Error())
				return
			}
			cp := bal
			sc.RunningHubBalance.Set(&cp)
			sc.RunningHubBalanceErr.Set("")
		})
	}

	if dirty {
		sc.persistRunningHubKey(a, site, draft, keySeq, func(err error) {
			sc.autoSaveMu.Lock()
			stillLatest := balSeq == sc.rhBalanceSeq
			sc.autoSaveMu.Unlock()
			if !stillLatest {
				return
			}
			if err != nil {
				sc.RunningHubBalanceBusy.Set(false)
				sc.RunningHubBalanceErr.Set(a.T("error_save_failed"))
				return
			}
			fetch()
		})
		return
	}
	fetch()
}

func (sc *SettingsController) addRunningHubEntries(a *AppState) {
	input := strings.TrimSpace(sc.RunningHubInputDraft.Peek())
	if input == "" || sc.RunningHubAdding.Peek() {
		return
	}
	sc.autoSaveMu.Lock()
	siteSeq := sc.rhSiteSeq
	sc.rhEntriesSeq++
	entriesSeq := sc.rhEntriesSeq
	reqKeySeq := map[string]uint64{
		RunningHubSiteCN:   sc.rhKeySeqBySite[RunningHubSiteCN],
		RunningHubSiteIntl: sc.rhKeySeqBySite[RunningHubSiteIntl],
	}
	sc.autoSaveMu.Unlock()

	sc.RunningHubAdding.Set(true)
	sc.RunningHubFeedback.Set("")
	sc.RunningHubFeedbackErr.Set(false)

	var res RunningHubState
	a.RPC("runninghub.addEntries", map[string]any{"input": input}, &res, func(err error) {
		sc.RunningHubAdding.Set(false)
		if err != nil {
			sc.RunningHubFeedback.Set(err.Error())
			sc.RunningHubFeedbackErr.Set(true)
			return
		}
		sc.RunningHubInputDraft.Set("")
		sc.applyRunningHubState(res, siteSeq, entriesSeq, reqKeySeq, false, true)
		if msg := strings.TrimSpace(res.Message); msg != "" {
			sc.RunningHubFeedback.Set(msg)
			sc.RunningHubFeedbackErr.Set(true)
		}
		sc.reloadUnified(a)
	})
}

func (sc *SettingsController) removeRunningHubEntry(a *AppState, key string) {
	if strings.TrimSpace(key) == "" {
		return
	}
	sc.autoSaveMu.Lock()
	siteSeq := sc.rhSiteSeq
	sc.rhEntriesSeq++
	entriesSeq := sc.rhEntriesSeq
	reqKeySeq := map[string]uint64{
		RunningHubSiteCN:   sc.rhKeySeqBySite[RunningHubSiteCN],
		RunningHubSiteIntl: sc.rhKeySeqBySite[RunningHubSiteIntl],
	}
	sc.autoSaveMu.Unlock()

	var res RunningHubState
	a.RPC("runninghub.removeEntry", map[string]any{"key": key}, &res, func(err error) {
		if err != nil {
			sc.RunningHubFeedback.Set(err.Error())
			sc.RunningHubFeedbackErr.Set(true)
			return
		}
		sc.applyRunningHubState(res, siteSeq, entriesSeq, reqKeySeq, false, true)
		sc.reloadUnified(a)
	})
}

func (sc *SettingsController) toggleRunningHubEntry(a *AppState, key string, enabled bool) {
	if strings.TrimSpace(key) == "" {
		return
	}
	sc.autoSaveMu.Lock()
	siteSeq := sc.rhSiteSeq
	sc.rhEntriesSeq++
	entriesSeq := sc.rhEntriesSeq
	reqKeySeq := map[string]uint64{
		RunningHubSiteCN:   sc.rhKeySeqBySite[RunningHubSiteCN],
		RunningHubSiteIntl: sc.rhKeySeqBySite[RunningHubSiteIntl],
	}
	sc.autoSaveMu.Unlock()

	var res RunningHubState
	a.RPC("runninghub.toggleEntry", map[string]any{"key": key, "enabled": enabled}, &res, func(err error) {
		if err != nil {
			sc.RunningHubFeedback.Set(err.Error())
			sc.RunningHubFeedbackErr.Set(true)
			return
		}
		sc.applyRunningHubState(res, siteSeq, entriesSeq, reqKeySeq, false, true)
		sc.reloadUnified(a)
	})
}

func (sc *SettingsController) refreshRunningHubEntries(a *AppState) {
	if sc.RunningHubRefreshing.Peek() {
		return
	}
	sc.autoSaveMu.Lock()
	siteSeq := sc.rhSiteSeq
	sc.rhEntriesSeq++
	entriesSeq := sc.rhEntriesSeq
	reqKeySeq := map[string]uint64{
		RunningHubSiteCN:   sc.rhKeySeqBySite[RunningHubSiteCN],
		RunningHubSiteIntl: sc.rhKeySeqBySite[RunningHubSiteIntl],
	}
	sc.autoSaveMu.Unlock()

	sc.RunningHubRefreshing.Set(true)
	sc.RunningHubFeedback.Set("")
	sc.RunningHubFeedbackErr.Set(false)

	var res RunningHubState
	a.RPC("runninghub.refresh", map[string]any{}, &res, func(err error) {
		sc.RunningHubRefreshing.Set(false)
		if err != nil {
			sc.RunningHubFeedback.Set(err.Error())
			sc.RunningHubFeedbackErr.Set(true)
			return
		}
		sc.applyRunningHubState(res, siteSeq, entriesSeq, reqKeySeq, false, true)
		if msg := strings.TrimSpace(res.Message); msg != "" {
			sc.RunningHubFeedback.Set(msg)
			sc.RunningHubFeedbackErr.Set(true)
		}
		sc.reloadUnified(a)
	})
}

// FlushPending immediately persists any dirty debounced settings inputs asynchronously before leaving a view.
func (sc *SettingsController) FlushPending(a *AppState) {
	provID := a.SettingsProviderID.Peek()
	if provID == "comfyui" {
		sc.flushComfyURL(a)
		sc.flushComfyToken(a)
	} else if provID == "runninghub" {
		sc.flushRunningHubKey(a)
	} else if provID != "" {
		sc.flushAPIKey(a, provID)
		sc.flushBaseURL(a, provID)
		sc.autoSaveMu.Lock()
		sc.lastDetailProv = ""
		sc.autoSaveMu.Unlock()
	}
}

// FlushPendingSync synchronously persists any dirty debounced settings inputs before closing or shutting down,
// without relying on the UI thread loop so writes finish before QuickJS persistence flush & shutdown.
func (sc *SettingsController) FlushPendingSync(a *AppState, ctx context.Context) {
	if ctx == nil {
		ctx = context.Background()
	}
	provID := a.SettingsProviderID.Peek()
	if provID == "comfyui" {
		urlDraft := sc.ComfyURLDraft.Peek()
		tokDraft := sc.ComfyTokenDraft.Peek()
		sc.autoSaveMu.Lock()
		if sc.comfyURLTimer != nil {
			sc.comfyURLTimer.Stop()
			sc.comfyURLTimer = nil
		}
		if sc.comfyTokenTimer != nil {
			sc.comfyTokenTimer.Stop()
			sc.comfyTokenTimer = nil
		}
		sc.comfyURLSeq++
		sc.comfyTokenSeq++
		dirtyURL := strings.TrimSpace(urlDraft) != strings.TrimSpace(sc.savedComfyURL)
		dirtyTok := strings.TrimSpace(tokDraft) != strings.TrimSpace(sc.savedComfyToken)
		sc.autoSaveMu.Unlock()

		if dirtyURL {
			if err := a.RPCSync(ctx, "comfy.saveConfig", map[string]any{"baseUrl": urlDraft}, nil); err == nil {
				sc.autoSaveMu.Lock()
				sc.savedComfyURL = urlDraft
				sc.autoSaveMu.Unlock()
			}
		}
		if dirtyTok {
			if err := a.RPCSync(ctx, "comfy.saveToken", map[string]any{"token": tokDraft}, nil); err == nil {
				sc.autoSaveMu.Lock()
				sc.savedComfyToken = tokDraft
				sc.autoSaveMu.Unlock()
			}
		}
		return
	}
	if provID == "runninghub" {
		keyDraft := sc.RunningHubKeyDraft.Peek()
		sc.autoSaveMu.Lock()
		site := sc.rhActiveSiteLocked()
		if sc.rhKeyTimer != nil {
			sc.rhKeyTimer.Stop()
			sc.rhKeyTimer = nil
			sc.rhKeyTimerSite = ""
		}
		if sc.rhKeySeqBySite == nil {
			sc.rhKeySeqBySite = map[string]uint64{}
		}
		sc.rhKeySeqBySite[site]++
		dirtyKey := strings.TrimSpace(keyDraft) != strings.TrimSpace(sc.rhEffectiveKeyLocked(site))
		sc.autoSaveMu.Unlock()

		if dirtyKey {
			if err := a.RPCSync(ctx, "runninghub.saveKey", map[string]any{"site": site, "key": keyDraft}, nil); err == nil {
				sc.autoSaveMu.Lock()
				if sc.rhSavedKeys == nil {
					sc.rhSavedKeys = map[string]string{}
				}
				sc.rhSavedKeys[site] = keyDraft
				delete(sc.rhPendingKeys, site)
				sc.autoSaveMu.Unlock()
			}
		}
		return
	}
	if provID == "" {
		return
	}

	keyDraft := sc.APIKeyDraft.Peek()
	baseDraft := sc.BaseURLDraft.Peek()
	sc.autoSaveMu.Lock()
	if sc.apiKeyTimer != nil {
		sc.apiKeyTimer.Stop()
		sc.apiKeyTimer = nil
	}
	if sc.baseURLTimer != nil {
		sc.baseURLTimer.Stop()
		sc.baseURLTimer = nil
	}
	sc.apiKeySeq++
	sc.baseURLSeq++
	dirtyKey := strings.TrimSpace(keyDraft) != strings.TrimSpace(sc.savedAPIKey)
	dirtyBase := strings.TrimSpace(baseDraft) != strings.TrimSpace(sc.savedBaseURL)
	sc.lastDetailProv = ""
	sc.autoSaveMu.Unlock()

	if dirtyKey {
		if err := a.RPCSync(ctx, "settings.saveProviderApiKey", map[string]any{"providerId": provID, "value": keyDraft}, nil); err == nil {
			sc.autoSaveMu.Lock()
			sc.savedAPIKey = keyDraft
			sc.autoSaveMu.Unlock()
		}
	}
	if dirtyBase {
		if err := a.RPCSync(ctx, "settings.saveLlmProviderBaseUrl", map[string]any{"providerId": provID, "baseUrl": baseDraft}, nil); err == nil {
			sc.autoSaveMu.Lock()
			sc.savedBaseURL = baseDraft
			sc.autoSaveMu.Unlock()
		}
	}
}

func (sc *SettingsController) reloadUnified(a *AppState) {
	var state UnifiedSettingsState
	a.RPC("settings.getUnifiedState", nil, &state, func(err error) {
		if err == nil {
			cp := state
			if prev := sc.Unified.Peek(); prev == nil || !reflect.DeepEqual(*prev, cp) {
				sc.Unified.Set(&cp)
			}
			sc.autoSaveMu.Lock()
			comfyURLDraft := sc.ComfyURLDraft.Peek()
			comfyURLIdle := sc.comfyURLTimer == nil && strings.TrimSpace(comfyURLDraft) == strings.TrimSpace(sc.savedComfyURL)
			comfyURLInitial := sc.comfyURLTimer == nil && comfyURLDraft == "" && strings.TrimSpace(sc.savedComfyURL) == ""
			comfyTokenIdle := sc.comfyTokenTimer == nil && strings.TrimSpace(sc.ComfyTokenDraft.Peek()) == strings.TrimSpace(sc.savedComfyToken)
			if snap := a.Snapshot.Peek(); snap != nil && (comfyURLIdle || comfyURLInitial) {
				sc.savedComfyURL = snap.Settings.ComfyConfig.BaseURL
				sc.ComfyURLDraft.Set(snap.Settings.ComfyConfig.BaseURL)
			}
			if comfyTokenIdle && sc.ComfyTokenDraft.Peek() != cp.ComfyToken {
				sc.savedComfyToken = cp.ComfyToken
				sc.ComfyTokenDraft.Set(cp.ComfyToken)
			}
			sc.autoSaveMu.Unlock()
		}
	})
}

func (sc *SettingsController) toggleGroupCollapsed(groupKey string) {
	prev := sc.CollapsedGroups.Peek()
	next := make(map[string]bool, len(prev)+1)
	for k, v := range prev {
		next[k] = v
	}
	next[groupKey] = !next[groupKey]
	sc.CollapsedGroups.Set(next)
}

// RenderSettingsView renders the complete Settings Center (General / Defaults / Providers + Details)
// with directional push-left / pop-right navigation for detail subpages and horizontal tab slides.
func RenderSettingsView(a *AppState, sc *SettingsController) {
	ui.Effect(func() {
		snap := a.Snapshot.Get()
		navNonce := a.SettingsNavNonce.Get()
		if snap == nil {
			return
		}
		if sc.Unified.Peek() == nil || sc.lastLoadedNonce != navNonce {
			sc.lastLoadedNonce = navNonce
			sc.autoSaveMu.Lock()
			sc.savedComfyURL = snap.Settings.ComfyConfig.BaseURL
			sc.autoSaveMu.Unlock()
			sc.ComfyURLDraft.Set(snap.Settings.ComfyConfig.BaseURL)
			sc.reloadUnified(a)
		}
	})

	c := ui.Current()
	reduce := c != nil && c.Preferences().ReduceMotion

	ui.Box().Key("settings-detail-viewport").Style(
		s.Width(s.Fill),
		s.Height(s.Fill),
		s.Overflow(s.Clip),
	).ChildExit(NavSlideChildExit(a.SettingsDetailSlideDir, reduce)).Children(func() {
		ui.DynamicOn(func() string {
			return a.SettingsProviderID.Get()
		}, func(provID string) {
			detailDir := a.SettingsDetailSlideDir.Peek()
			if provID != "" {
				ui.Box().Key("settings-detail-"+provID).Style(
					s.Position(s.Absolute),
					s.Insets(0),
					s.Background(func() s.Color { return a.Palette().Bg }),
					NavSlideTransition(detailDir, reduce),
				).Children(func() {
					if provID == "comfyui" {
						renderComfyDetailSubpage(a, sc)
					} else if provID == "runninghub" {
						renderRunningHubDetailSubpage(a, sc)
					} else {
						renderProviderDetailSubpage(a, sc, provID)
					}
				})
				return
			}

			ui.Column().Key("settings-root").Style(
				s.Position(s.Absolute),
				s.Insets(0),
				s.Background(func() s.Color { return a.Palette().Bg }),
				NavSlideTransition(detailDir, reduce),
			).Children(func() {
				renderSettingsTabBar(a)

				ui.Box().Key("settings-tab-viewport").Style(
					s.Width(s.Fill),
					s.Grow(1),
					s.MinHeight(0),
					s.Overflow(s.Clip),
				).ChildExit(TabSlideChildExit(a.SettingsTabSlideDir, reduce)).Children(func() {
					ui.DynamicOn(func() SettingsTab {
						return a.SettingsTab.Get()
					}, func(tab SettingsTab) {
						tabDir := a.SettingsTabSlideDir.Peek()
						ui.Box().Key("settings-tab-"+string(tab)).Style(
							s.Position(s.Absolute),
							s.Insets(0),
							s.Background(func() s.Color { return a.Palette().Bg }),
							TabSlideTransition(tabDir, reduce),
						).Children(func() {
							switch tab {
							case SettingsTabProviders:
								renderProvidersListTab(a, sc)
							case SettingsTabDefaults:
								renderDefaultsTab(a, sc)
							default:
								renderGeneralTab(a, sc)
							}
						})
					})
				})
			})
		})
	})
}

func renderSettingsTabBar(a *AppState) {
	ui.Dynamic(func() {
		p := a.Palette()
		curTab := a.SettingsTab.Get()
		c := ui.Current()
		reduce := c != nil && c.Preferences().ReduceMotion

		ui.Row().Key("settings-tab-bar").Style(
			s.Width(s.Fill), s.Height(32), s.Padding(0, 10, 0, 6),
			s.Align(s.Center), s.Gap(12),
			s.BorderWidth(0, 0, 1, 0), s.BorderColor(p.Divider), s.Shrink(0),
		).Children(func() {
			PsIconButton(a, IconChevronLeft, a.T("settings_back"), 24, false, a.CloseSettings)
			renderTab := func(id SettingsTab, label string) {
				isAct := curTab == id
				fg := p.TextMuted
				wt := s.Regular
				if isAct {
					fg = p.Text
					wt = s.Medium
				}
				col := ui.Column().Key("stab-"+string(id)).Style(
					s.Height(32), s.Justify(s.SpaceBetween), s.Align(s.Center),
					s.Cursor(s.CursorPointer),
					ColorTransition(reduce),
				)
				col.OnClick(func() { a.SelectSettingsTab(id) })
				col.Children(func() {
					ui.Box().Style(s.Height(2))
					ui.Text(label).Style(s.FontSize(12), s.FontWeight(wt), s.TextColor(fg), s.SingleLine(true))
					ind := s.Transparent
					if isAct {
						ind = p.Accent
					}
					ui.Box().Style(s.Width(s.Fill), s.Height(2), s.Radius(1), s.Background(ind))
				})
			}
			renderTab(SettingsTabGeneral, a.T("tab_settings_general"))
			renderTab(SettingsTabDefaults, a.T("tab_settings_defaults"))
			renderTab(SettingsTabProviders, a.T("tab_settings_providers"))
		})
	})
}

// =========================================================================
// Shared Photoshop Inspector Chrome Helpers (matching ps-theme.css)
// =========================================================================

type subtabItem struct {
	key   string
	label string
}

func renderSubtabStrip(a *AppState, tinted bool, items []subtabItem, activeKey string, onSelect func(string)) {
	p := a.Palette()
	c := ui.Current()
	reduce := c != nil && c.Preferences().ReduceMotion
	bg := s.Transparent
	indColor := p.TextMuted
	indHeight := float32(1.5)
	if tinted {
		bg = p.SectionHeaderBg
		indColor = p.Accent
		indHeight = 2
	}
	ui.Row().Style(
		s.Width(s.Fill),
		s.Height(28),
		s.Padding(0, 10),
		s.Align(s.Center),
		s.Gap(14),
		s.Background(bg),
		s.BorderWidth(0, 0, 1, 0),
		s.BorderColor(p.Divider),
		s.Shrink(0),
	).Children(func() {
		for _, item := range items {
			it := item
			isAct := it.key == activeKey
			fg := p.TextSubtle
			wt := s.Regular
			if isAct {
				fg = p.Text
				wt = s.Medium
			}
			tab := ui.Column().Key("subtab-"+it.key).Style(
				s.Height(28),
				s.Justify(s.SpaceBetween),
				s.Align(s.Center),
				s.Cursor(s.CursorPointer),
				ColorTransition(reduce),
			)
			tab.OnClick(func() {
				if onSelect != nil && it.key != activeKey {
					onSelect(it.key)
				}
			})
			tab.Children(func() {
				ui.Box().Style(s.Height(2))
				ui.Text(it.label).Style(s.FontSize(11), s.FontWeight(wt), s.TextColor(fg), s.SingleLine(true))
				ind := s.Transparent
				if isAct {
					ind = indColor
				}
				ui.Box().Style(s.Width(s.Fill), s.Height(indHeight), s.Background(ind))
			})
		}
	})
}

func renderInspectorHeader(a *AppState, title, count, linkLabel string, onLink func()) {
	p := a.Palette()
	ui.Row().Style(
		s.Width(s.Fill),
		s.MinHeight(25),
		s.Padding(4, 10),
		s.Align(s.Center),
		s.Justify(s.SpaceBetween),
		s.Gap(6),
		s.Background(p.SectionHeaderBg),
		s.BorderWidth(0, 0, 1, 0),
		s.BorderColor(p.Border),
		s.Shrink(0),
	).Children(func() {
		ui.Text(title).Style(
			s.FontSize(11),
			s.FontWeight(s.Semibold),
			s.TextColor(p.Text),
			s.SingleLine(true),
		)
		if linkLabel != "" && onLink != nil {
			link := ui.ButtonBase().Style(
				s.Background(s.Transparent),
				s.BorderWidth(0),
				s.Padding(0),
				s.Cursor(s.CursorPointer),
			)
			link.Children(func() {
				ui.Text(linkLabel).Style(s.FontSize(11), s.TextColor(p.Link), s.SingleLine(true))
			})
			link.OnClick(onLink)
		} else if count != "" {
			ui.Text(count).Style(s.FontSize(11), s.TextColor(p.TextSubtle), s.SingleLine(true))
		}
	})
}

func renderAccordionHeader(a *AppState, key, title, count string, open bool, topBorder bool, onToggle func()) {
	p := a.Palette()
	c := ui.Current()
	reduce := c != nil && c.Preferences().ReduceMotion
	topW := float32(0)
	if topBorder {
		topW = 1
	}
	hdr := ui.ButtonBase().Key(key).Style(
		s.Width(s.Fill),
		s.MinHeight(25),
		s.Padding(4, 10),
		s.Align(s.Center),
		s.Justify(s.SpaceBetween),
		s.Gap(6),
		s.Background(p.SectionHeaderBg),
		s.BorderWidth(topW, 0, 1, 0),
		s.BorderColor(p.Border),
		s.Cursor(s.CursorPointer),
		s.Hover(s.Background(p.SurfaceHover)),
		ColorTransition(reduce),
		s.Shrink(0),
	)
	hdr.OnClick(onToggle)
	hdr.Children(func() {
		ui.Row().Style(s.Align(s.Center), s.Gap(5), s.MinWidth(0)).Children(func() {
			ic := IconChevronRight
			if open {
				ic = IconChevronDown
			}
			if svg := a.Icons.Get(ic); svg != nil {
				ui.Icon(svg).Style(s.Width(12), s.Height(12), s.TextColor(p.TextMuted), s.Shrink(0))
			}
			ui.Text(title).Style(
				s.FontSize(11),
				s.FontWeight(s.Semibold),
				s.TextColor(p.Text),
				s.SingleLine(true),
			)
		})
		if count != "" {
			ui.Text(count).Style(s.FontSize(11), s.TextColor(p.TextSubtle), s.SingleLine(true), s.Shrink(0))
		}
	})
}

// =========================================================================
// Provider Entries & Providers List Tab
// =========================================================================

type providerEntry struct {
	id          string
	name        string
	group       string // "cloud" | "local" | "llm"
	hasImage    bool
	hasLlm      bool
	enabled     bool
	hasKey      bool
	apiKeyURL   string
	imgProv     *SerializedProviderInfo
	llmProv     *ManagedLlmProvider
	imageModels []SerializedModelSummary
}

func buildProviderEntries(a *AppState, snap *HostSnapshot, uni *UnifiedSettingsState, rh *RunningHubState) []providerEntry {
	llmByID := map[string]*ManagedLlmProvider{}
	if uni != nil {
		for i := range uni.LlmProviders {
			cp := uni.LlmProviders[i]
			llmByID[cp.ID] = &cp
		}
	}

	allImageModels := snap.AllModels
	if uni != nil && len(uni.AllImageModels) > 0 {
		allImageModels = uni.AllImageModels
	}
	imgModelsByProv := map[string][]SerializedModelSummary{}
	for _, m := range allImageModels {
		pid := strings.ToLower(m.ProviderID)
		if pid == "comfyui" {
			continue
		}
		imgModelsByProv[pid] = append(imgModelsByProv[pid], m)
	}

	var entries []providerEntry
	seen := map[string]bool{}
	for i := range snap.Providers {
		pr := snap.Providers[i]
		pid := strings.ToLower(pr.ID)
		seen[pid] = true
		lp := llmByID[pid]
		cp := pr
		hasKey := pr.HasKey || (lp != nil && lp.HasKey)
		name := a.T(pr.LabelKey)
		apiKeyURL := pr.APIKeyURL
		if pid == "runninghub" {
			if name == "" || name == pr.LabelKey {
				name = "RunningHub"
			}
			if rh != nil {
				apiKeyURL = RunningHubAPIKeyURL(rh.NormalizedSite())
			} else if apiKeyURL == "" {
				apiKeyURL = RunningHubAPIKeyURL(RunningHubSiteCN)
			}
		} else if uni != nil {
			if k, ok := uni.ProviderKeys[pid]; ok {
				hasKey = strings.TrimSpace(k) != ""
			}
		}
		entries = append(entries, providerEntry{
			id:          pid,
			name:        name,
			group:       "cloud",
			hasImage:    true,
			hasLlm:      lp != nil,
			enabled:     hasKey && (pr.Enabled || (lp != nil && lp.Enabled)),
			hasKey:      hasKey,
			apiKeyURL:   apiKeyURL,
			imgProv:     &cp,
			llmProv:     lp,
			imageModels: imgModelsByProv[pid],
		})
	}
	if !seen["runninghub"] {
		site := RunningHubSiteCN
		hasKey := false
		if rh != nil {
			site = rh.NormalizedSite()
			hasKey = strings.TrimSpace(rh.KeyForSite(site)) != ""
		}
		entries = append(entries, providerEntry{
			id:          "runninghub",
			name:        "RunningHub",
			group:       "cloud",
			hasImage:    true,
			enabled:     hasKey,
			hasKey:      hasKey,
			apiKeyURL:   RunningHubAPIKeyURL(site),
			imageModels: imgModelsByProv["runninghub"],
		})
		seen["runninghub"] = true
	}
	// Local ComfyUI entry
	entries = append(entries, providerEntry{
		id:       "comfyui",
		name:     "ComfyUI",
		group:    "local",
		hasImage: true,
		enabled:  snap.Settings.ComfyConfig.Enabled,
		hasKey:   strings.TrimSpace(snap.Settings.ComfyConfig.BaseURL) != "",
	})
	seen["comfyui"] = true

	// Pure LLM providers
	if uni != nil {
		for i := range uni.LlmProviders {
			lp := uni.LlmProviders[i]
			if seen[lp.ID] {
				continue
			}
			cp := lp
			hasKey := lp.HasKey
			if k, ok := uni.ProviderKeys[lp.ID]; ok {
				hasKey = strings.TrimSpace(k) != ""
			}
			entries = append(entries, providerEntry{
				id:        lp.ID,
				name:      lp.DisplayName,
				group:     "llm",
				hasLlm:    true,
				enabled:   hasKey && lp.Enabled,
				hasKey:    hasKey,
				apiKeyURL: lp.APIKeyURL,
				llmProv:   &cp,
			})
		}
	}
	return entries
}

func providerMatchesQuery(ent providerEntry, uni *UnifiedSettingsState, rh *RunningHubState, q string) bool {
	if q == "" {
		return true
	}
	if strings.Contains(strings.ToLower(ent.name), q) || strings.Contains(strings.ToLower(ent.id), q) {
		return true
	}
	for _, m := range ent.imageModels {
		if strings.Contains(strings.ToLower(m.Name), q) || strings.Contains(strings.ToLower(m.ID), q) {
			return true
		}
	}
	if ent.llmProv != nil {
		for _, m := range ent.llmProv.Models {
			if strings.Contains(strings.ToLower(m.Label), q) || strings.Contains(strings.ToLower(m.ID), q) {
				return true
			}
		}
	}
	if ent.id == "comfyui" && uni != nil {
		for _, r := range uni.ComfyRecords {
			if strings.Contains(strings.ToLower(r.Name), q) {
				return true
			}
		}
	}
	if ent.id == "runninghub" && rh != nil {
		for _, r := range rh.Entries {
			if strings.Contains(strings.ToLower(r.Name), q) || strings.Contains(strings.ToLower(r.ID), q) {
				return true
			}
		}
	}
	return false
}

func renderProvidersListTab(a *AppState, sc *SettingsController) {
	openDetail := func(ent providerEntry) {
		sc.autoSaveMu.Lock()
		sc.lastDetailProv = ""
		sc.autoSaveMu.Unlock()
		sc.DetailFeedback.Set("")
		sc.DetailModelSearch.Set("")
		sc.OtherModelsOpen.Set(false)
		if ent.hasImage && ent.hasLlm {
			if a.SettingsFilter.Peek() == FilterLLM {
				sc.DetailSubTab.Set("llm")
			} else {
				sc.DetailSubTab.Set("image")
			}
		} else if ent.hasImage {
			sc.DetailSubTab.Set("image")
		} else {
			sc.DetailSubTab.Set("llm")
		}
		a.OpenProviderDetail(ent.id)
		if tour := a.Tour.Peek(); tour != nil && tour.Flow == "cloud" && tour.Step == 0 && ent.id != "comfyui" {
			a.Tour.Set(&OnboardingTourState{Flow: "cloud", Step: 1})
		}
	}

	ui.Column().Style(s.Width(s.Fill), s.Height(s.Fill)).Children(func() {
		// Top search strip (stably mounted so typing never loses focus)
		ui.Row().Style(
			s.Width(s.Fill), s.Padding(8, 10, 4, 10), s.Gap(6), s.Align(s.Center), s.Shrink(0),
		).Children(func() {
			ui.Box().Style(s.Grow(1), s.MinWidth(0)).Children(func() {
				PsTextField(a, TextFieldOptions{
					Value:         sc.ProviderSearch,
					PlaceholderFn: func() string { return a.T("settings_search_providers") },
					LeadingIcon:   IconSearch,
					Compact:       true,
				})
			})
			ui.Dynamic(func() {
				p := a.Palette()
				c := ui.Current()
				reduce := c != nil && c.Preferences().ReduceMotion
				addBtn := ui.ButtonBase().Style(
					s.Width(24), s.Height(24), s.Radius(4),
					s.Background(p.Surface), s.BorderWidth(1), s.BorderColor(p.InputBorder),
					s.Align(s.Center), s.Justify(s.Center), s.Cursor(s.CursorPointer),
					s.Hover(s.Background(s.Palette.SurfaceHover), s.BorderColor(s.Palette.BorderStrong)),
					s.Pressed(s.Background(s.Palette.SurfacePressed)),
					ColorTransition(reduce),
					s.Shrink(0),
				).Tooltip(a.T("settings_custom_add_provider"))
				addBtn.Children(func() {
					if svg := a.Icons.Get(IconPlus); svg != nil {
						ui.Icon(svg).Style(s.Width(13), s.Height(13), s.TextColor(p.TextMuted))
					}
				})
				addBtn.OnClick(func() {
					snap := a.Snapshot.Peek()
					if snap == nil {
						return
					}
					for _, e := range buildProviderEntries(a, snap, sc.Unified.Peek(), sc.RunningHubState.Peek()) {
						if e.id == "custom" {
							openDetail(e)
							return
						}
					}
				})
			})
		})

		// Underline filter sub-tab strip + flat collapsible provider inspector list
		ui.Dynamic(func() {
			snap := a.Snapshot.Get()
			if snap == nil {
				return
			}
			p := a.Palette()
			c := ui.Current()
			reduce := c != nil && c.Preferences().ReduceMotion
			uni := sc.Unified.Get()
			rh := sc.RunningHubState.Get()
			entries := buildProviderEntries(a, snap, uni, rh)
			filter := a.SettingsFilter.Get()
			collapsed := sc.CollapsedGroups.Get()
			q := strings.ToLower(strings.TrimSpace(sc.ProviderSearch.Get()))

			ui.Column().Style(s.Width(s.Fill), s.Grow(1), s.MinHeight(0)).Children(func() {
				renderSubtabStrip(a, false, []subtabItem{
					{key: string(FilterAll), label: a.T("settings_filter_all")},
					{key: string(FilterImage), label: a.T("settings_filter_image")},
					{key: string(FilterLLM), label: a.T("settings_filter_llm")},
					{key: string(FilterLocal), label: a.T("settings_filter_local")},
				}, string(filter), func(v string) {
					a.SettingsFilter.Set(ProviderFilter(v))
				})

				provScroll := ui.ScrollView().Style(
					s.Width(s.Fill), s.Grow(1), s.MinHeight(0),
					s.Padding(0), s.Gap(0),
				)
				AttachSmoothScroll(provScroll, "settings-providers-list", reduce)
				provScroll.Children(func() {
					totalShown := 0
					renderGroup := func(grp, title string) {
						var matched []providerEntry
						for _, e := range entries {
							if e.group != grp {
								continue
							}
							if filter == FilterImage && !e.hasImage {
								continue
							}
							if filter == FilterLLM && !e.hasLlm {
								continue
							}
							if filter == FilterLocal && e.group != "local" {
								continue
							}
							if !providerMatchesQuery(e, uni, rh, q) {
								continue
							}
							matched = append(matched, e)
						}
						if len(matched) == 0 {
							return
						}
						totalShown += len(matched)
						isOpen := !collapsed[grp] || q != ""
						renderAccordionHeader(a, "prov-grp-"+grp, title, strconv.Itoa(len(matched)), isOpen, false, func() {
							sc.toggleGroupCollapsed(grp)
						})
						if !isOpen {
							return
						}
						for _, item := range matched {
							ent := item
							rowAttrs := []s.Attr{
								s.Width(s.Fill), s.Height(34), s.Padding(0, 10),
								s.BorderWidth(0, 0, 1, 0), s.BorderColor(p.Divider),
								s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8),
								s.Hover(s.Background(p.CardBgHover)),
								ColorTransition(reduce),
								s.Shrink(0),
							}
							if !ent.enabled {
								rowAttrs = append(rowAttrs, s.Opacity(0.56))
							}
							ui.Row().Key("prov-"+ent.id).Style(rowAttrs...).Children(func() {
								mainBtn := ui.Row().Style(
									s.Grow(1), s.MinWidth(0), s.Height(s.Fill),
									s.Align(s.Center), s.Gap(8), s.Cursor(s.CursorPointer),
								)
								mainBtn.OnClick(func() { openDetail(ent) })
								mainBtn.Children(func() {
									if svg := a.Icons.ProviderIcon(ent.id, p.Dark); svg != nil {
										ui.Image(svg).Style(s.Width(15), s.Height(15), s.Shrink(0))
									} else if svg := a.Icons.Get(IconCloud); svg != nil {
										ui.Icon(svg).Style(s.Width(14), s.Height(14), s.TextColor(p.TextMuted), s.Shrink(0))
									}
									ui.Text(ent.name).Style(s.Grow(1), s.MinWidth(0), s.SingleLine(true), s.FontSize(12), s.TextColor(p.Text))
								})

								ui.Row().Style(s.Align(s.Center), s.Gap(8), s.Shrink(0)).Children(func() {
									PsSwitch(a, ent.enabled, false, func(next bool) {
										if ent.id == "comfyui" {
											a.RPC("comfy.saveConfig", map[string]any{"enabled": next, "byUser": true}, nil, func(error) { sc.reloadUnified(a) })
											return
										}
										if !ent.hasKey {
											if next {
												openDetail(ent)
											}
											return
										}
										if ent.hasImage {
											a.RPC("models.setProviderEnabled", map[string]any{"providerId": ent.id, "enabled": next}, nil, func(error) { sc.reloadUnified(a) })
										} else if ent.hasLlm {
											a.RPC("settings.setLlmProviderEnabled", map[string]any{"providerId": ent.id, "enabled": next}, nil, func(error) { sc.reloadUnified(a) })
										}
									})
									chev := ui.Box().Style(s.Align(s.Center), s.Justify(s.Center), s.Cursor(s.CursorPointer))
									chev.OnClick(func() { openDetail(ent) })
									chev.Children(func() {
										if svg := a.Icons.Get(IconChevronRight); svg != nil {
											ui.Icon(svg).Style(s.Width(13), s.Height(13), s.TextColor(p.TextSubtle))
										}
									})
								})
							})
						}
					}

					renderGroup("cloud", a.T("settings_group_cloud_image"))
					renderGroup("local", a.T("settings_group_local"))
					renderGroup("llm", a.T("settings_group_llm"))

					if totalShown == 0 {
						ui.Box().Style(s.Width(s.Fill), s.Padding(18, 12), s.Align(s.Center), s.Justify(s.Center)).Children(func() {
							ui.Text(a.T("settings_empty_providers")).Style(s.FontSize(11), s.TextColor(p.TextSubtle))
						})
					}
				})
			})
		})
	})
}

// =========================================================================
// Provider Detail View (Photoshop Properties Inspector Style)
// =========================================================================

func renderProviderDetailSubpage(a *AppState, sc *SettingsController, provID string) {
	findEntry := func(snap *HostSnapshot, uni *UnifiedSettingsState) *providerEntry {
		if snap == nil {
			return nil
		}
		for _, e := range buildProviderEntries(a, snap, uni, sc.RunningHubState.Peek()) {
			if e.id == provID {
				cp := e
				return &cp
			}
		}
		return nil
	}

	ui.Effect(func() {
		snap := a.Snapshot.Get()
		uni := sc.Unified.Get()
		sc.autoSaveMu.Lock()
		alreadyLoaded := sc.lastDetailProv == provID
		sc.autoSaveMu.Unlock()
		if snap == nil || uni == nil || alreadyLoaded {
			return
		}
		ent := findEntry(snap, uni)
		if ent == nil {
			return
		}
		sc.autoSaveMu.Lock()
		sc.lastDetailProv = provID
		sc.savedAPIKey = uni.ProviderKeys[provID]
		baseURL := ""
		if ent.llmProv != nil {
			baseURL = ent.llmProv.BaseURL
		}
		sc.savedBaseURL = baseURL
		sc.autoSaveMu.Unlock()
		sc.APIKeyDraft.Set(uni.ProviderKeys[provID])
		sc.BaseURLDraft.Set(baseURL)
		sc.DetailFeedback.Set("")
		sc.DetailFeedbackErr.Set(false)
	})

	ui.Column().Style(s.Width(s.Fill), s.Height(s.Fill)).Children(func() {
		// Detail Header Bar (.ps-detail-bar)
		ui.Dynamic(func() {
			snap := a.Snapshot.Get()
			uni := sc.Unified.Get()
			ent := findEntry(snap, uni)
			if ent == nil {
				return
			}
			p := a.Palette()
			ui.Row().Style(
				s.Width(s.Fill), s.Height(34), s.Padding(0, 10, 0, 6),
				s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(6),
				s.Background(p.SectionHeaderBg),
				s.BorderWidth(0, 0, 1, 0), s.BorderColor(p.Divider), s.Shrink(0),
			).Children(func() {
				ui.Row().Style(s.Grow(1), s.MinWidth(0), s.Align(s.Center), s.Gap(6)).Children(func() {
					PsIconButton(a, IconChevronLeft, a.T("settings_back"), 24, false, a.CloseProviderDetail)
					if svg := a.Icons.ProviderIcon(provID, p.Dark); svg != nil {
						ui.Image(svg).Style(s.Width(15), s.Height(15), s.Shrink(0))
					}
					ui.Text(ent.name).Style(s.Grow(1), s.MinWidth(0), s.SingleLine(true), s.FontSize(12), s.FontWeight(s.Semibold), s.TextColor(p.Text))
				})
				PsSwitch(a, ent.enabled, false, func(next bool) {
					if !ent.hasKey && next {
						return
					}
					if ent.hasImage {
						a.RPC("models.setProviderEnabled", map[string]any{"providerId": provID, "enabled": next}, nil, func(error) { sc.reloadUnified(a) })
					} else if ent.hasLlm {
						a.RPC("settings.setLlmProviderEnabled", map[string]any{"providerId": provID, "enabled": next}, nil, func(error) { sc.reloadUnified(a) })
					}
				})
			})
		})

		c := ui.Current()
		reduce := c != nil && c.Preferences().ReduceMotion
		detailScroll := ui.ScrollView().Style(
			s.Width(s.Fill), s.Grow(1), s.MinHeight(0),
			s.Padding(0), s.Gap(0),
		)
		AttachSmoothScroll(detailScroll, "settings-provider-detail-"+provID, reduce)
		detailScroll.Children(func() {
			// 1. Credential & Endpoint Inspector Block (.ps-inspector-block)
			ui.Column().Style(
				s.Width(s.Fill),
				s.Padding(10, 10, 12, 10),
				s.Gap(8),
				s.BorderWidth(0, 0, 1, 0),
				s.BorderColor(func() s.Color { return a.Palette().Divider }),
				s.Shrink(0),
			).Children(func() {
				// API Key label + inline external link + auto-saving full-width input
				ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
					ui.Dynamic(func() {
						p := a.Palette()
						ent := findEntry(a.Snapshot.Get(), sc.Unified.Get())
						ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(4)).Children(func() {
							ui.Text(a.T("prompt_opt_label_api_key")).Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(p.Text))
							if ent != nil && ent.apiKeyURL != "" {
								url := ent.apiKeyURL
								PsIconButton(a, IconExternalLink, url, 18, false, func() {
									a.RPC("app.openExternal", map[string]any{"url": url}, nil, nil)
								})
							}
						})
					})
					PsTextField(a, TextFieldOptions{
						Value:         sc.APIKeyDraft,
						PlaceholderFn: func() string { return a.T("placeholder_api_key") },
						Password:      true,
						OnChange:      func(v string) { sc.scheduleSaveAPIKey(a, provID, v) },
						OnBlur:        func(string) { sc.flushAPIKey(a, provID) },
						OnSubmit:      func(string) { sc.flushAPIKey(a, provID) },
					})
				})

				// Optional / required Base URL (auto-saving full-width input when applicable)
				ui.Show(func() bool {
					ent := findEntry(a.Snapshot.Get(), sc.Unified.Get())
					if ent == nil || ent.llmProv == nil {
						return false
					}
					if ent.hasImage && sc.DetailSubTab.Get() != "llm" {
						return false
					}
					return ent.llmProv.RequiresBaseURL || ent.llmProv.OptionalBaseURL
				}, func() {
					ph := ""
					if ent := findEntry(a.Snapshot.Peek(), sc.Unified.Peek()); ent != nil && ent.llmProv != nil {
						ph = ent.llmProv.BaseURLPlaceholder
					}
					ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
						ui.Text(func() string { return a.T("prompt_opt_label_base_url") }).Style(
							s.FontSize(12), s.TextColor(func() s.Color { return a.Palette().TextMuted }),
						)
						PsTextField(a, TextFieldOptions{
							Value:       sc.BaseURLDraft,
							Placeholder: ph,
							OnChange:    func(v string) { sc.scheduleSaveBaseURL(a, provID, v) },
							OnBlur:      func(string) { sc.flushBaseURL(a, provID) },
							OnSubmit:    func(string) { sc.flushBaseURL(a, provID) },
						})
					})
				})

				// Feedback status line
				ui.Dynamic(func() {
					fb := sc.DetailFeedback.Get()
					if fb == "" {
						return
					}
					p := a.Palette()
					col := p.Success
					if sc.DetailFeedbackErr.Get() {
						col = p.DangerText
					}
					ui.Text(fb).Style(s.FontSize(11), s.TextColor(col))
				})
			})

			// 2. Capability Sub-Tabs (.ps-subtab-strip.tinted) or Single-Mode Section Header (.ps-inspector-hd)
			ui.Dynamic(func() {
				snap := a.Snapshot.Get()
				uni := sc.Unified.Get()
				ent := findEntry(snap, uni)
				if ent == nil {
					return
				}
				activeMode := sc.DetailSubTab.Get()
				if !ent.hasImage {
					activeMode = "llm"
				} else if !ent.hasLlm {
					activeMode = "image"
				}

				enabledImg := 0
				for _, m := range ent.imageModels {
					if !m.Hidden {
						enabledImg++
					}
				}
				enabledLlm, totalLlm := 0, 0
				if ent.llmProv != nil {
					totalLlm = len(ent.llmProv.Models)
					for _, m := range ent.llmProv.Models {
						if m.Enabled {
							enabledLlm++
						}
					}
				}

				if ent.hasImage && ent.hasLlm {
					renderSubtabStrip(a, true, []subtabItem{
						{
							key: "image",
							label: a.T("settings_subtab_image_models",
								"enabled", strconv.Itoa(enabledImg),
								"total", strconv.Itoa(len(ent.imageModels)),
							),
						},
						{
							key: "llm",
							label: a.T("settings_subtab_llm_models",
								"enabled", strconv.Itoa(enabledLlm),
								"total", strconv.Itoa(totalLlm),
							),
						},
					}, activeMode, func(v string) {
						sc.DetailSubTab.Set(v)
						sc.DetailModelSearch.Set("")
					})
				} else if activeMode == "image" {
					renderInspectorHeader(a, a.T("settings_section_image_models"), fmt.Sprintf("%d/%d", enabledImg, len(ent.imageModels)), "", nil)
				} else {
					renderInspectorHeader(a, a.T("settings_section_llm_models"), fmt.Sprintf("%d/%d", enabledLlm, totalLlm), "", nil)
				}
			})

			// 3. Model Search + Batch / Fetch Strip (.ps-settings-search-strip)
			ui.Row().Style(
				s.Width(s.Fill),
				s.Padding(8, 10, 6, 10),
				s.Gap(6),
				s.Align(s.Center),
				s.BorderWidth(0, 0, 1, 0),
				s.BorderColor(func() s.Color { return a.Palette().Divider }),
				s.Shrink(0),
			).Children(func() {
				ui.Box().Style(s.Grow(1), s.MinWidth(0)).Children(func() {
					PsTextField(a, TextFieldOptions{
						Value:         sc.DetailModelSearch,
						PlaceholderFn: func() string { return a.T("settings_search_models") },
						LeadingIcon:   IconSearch,
						Compact:       true,
					})
				})
				ui.Dynamic(func() {
					snap := a.Snapshot.Get()
					uni := sc.Unified.Get()
					ent := findEntry(snap, uni)
					if ent == nil {
						return
					}
					activeMode := sc.DetailSubTab.Get()
					if !ent.hasImage {
						activeMode = "llm"
					} else if !ent.hasLlm {
						activeMode = "image"
					}
					if activeMode == "image" {
						mq := strings.ToLower(strings.TrimSpace(sc.DetailModelSearch.Get()))
						primary, other := splitProviderImageModels(ent.imageModels, mq)
						otherOpen := sc.OtherModelsOpen.Get() || mq != ""
						visible := primary
						if len(other) > 0 && otherOpen {
							visible = append(append([]SerializedModelSummary(nil), primary...), other...)
						}
						allEnabled := len(visible) > 0
						visibleIDs := make([]string, 0, len(visible))
						for _, m := range visible {
							visibleIDs = append(visibleIDs, m.ID)
							if m.Hidden {
								allEnabled = false
							}
						}
						btnLabel := a.T("settings_btn_enable_all")
						if allEnabled {
							btnLabel = a.T("settings_btn_disable_all")
						}
						PsButton(a, ButtonOptions{
							Label: btnLabel, Small: true, Variant: BtnSecondary,
							Disabled: len(visibleIDs) == 0,
							OnClick: func() {
								a.RPC("models.setProviderModelsVisibility", map[string]any{
									"providerId": provID,
									"visible":    !allEnabled,
									"modelIds":   visibleIDs,
								}, nil, func(error) { sc.reloadUnified(a) })
							},
						})
					} else if ent.llmProv != nil && (ent.llmProv.SupportsModelDiscovery || strings.TrimSpace(sc.BaseURLDraft.Get()) != "") {
						PsButton(a, ButtonOptions{
							Label: a.T("prompt_opt_btn_fetch_models"), Icon: IconRefresh, Small: true, Variant: BtnSecondary,
							Loading: sc.FetchingModels.Get(), Disabled: sc.FetchingModels.Get(),
							OnClick: func() {
								sc.FetchingModels.Set(true)
								var res struct {
									Models []struct {
										ID    string `json:"id"`
										Label string `json:"label"`
									} `json:"models"`
								}
								a.RPC("promptOpt.discoverModels", map[string]any{
									"providerId": provID,
									"apiKey":     sc.APIKeyDraft.Peek(),
									"baseUrl":    sc.BaseURLDraft.Peek(),
								}, &res, func(err error) {
									sc.FetchingModels.Set(false)
									if err != nil {
										sc.DetailFeedback.Set(err.Error())
										sc.DetailFeedbackErr.Set(true)
										return
									}
									models := make([]map[string]any, 0, len(res.Models))
									for _, m := range res.Models {
										lbl := m.Label
										if lbl == "" {
											lbl = m.ID
										}
										models = append(models, map[string]any{
											"id":             m.ID,
											"label":          lbl,
											"supportsVision": true,
										})
									}
									if len(models) > 0 {
										a.RPC("settings.addLlmModels", map[string]any{
											"providerId": provID,
											"models":     models,
										}, nil, func(error) { sc.reloadUnified(a) })
									}
									sc.DetailFeedback.Set(a.T("prompt_opt_models_fetched", "count", strconv.Itoa(len(res.Models))))
									sc.DetailFeedbackErr.Set(false)
								})
							},
						})
					}
				})
			})

			// 4. Manual custom LLM model add bar (custom OpenAI-compatible provider only)
			ui.Show(func() bool {
				ent := findEntry(a.Snapshot.Get(), sc.Unified.Get())
				if ent == nil || ent.llmProv == nil || ent.llmProv.ID != "custom" {
					return false
				}
				return !ent.hasImage || sc.DetailSubTab.Get() == "llm"
			}, func() {
				addCustomModel := func() {
					id := strings.TrimSpace(sc.CustomModelDraft.Peek())
					if id == "" {
						return
					}
					sc.CustomModelDraft.Set("")
					a.RPC("settings.addLlmModels", map[string]any{
						"providerId": provID,
						"models": []map[string]any{{
							"id":             id,
							"label":          id,
							"supportsVision": true,
						}},
					}, nil, func(error) { sc.reloadUnified(a) })
				}
				ui.Row().Style(
					s.Width(s.Fill), s.Padding(6, 10), s.Gap(6), s.Align(s.Center),
					s.BorderWidth(0, 0, 1, 0), s.BorderColor(func() s.Color { return a.Palette().Divider }),
					s.Shrink(0),
				).Children(func() {
					ui.Box().Style(s.Grow(1), s.MinWidth(0)).Children(func() {
						PsTextField(a, TextFieldOptions{
							Value:         sc.CustomModelDraft,
							PlaceholderFn: func() string { return a.T("settings_placeholder_add_model") },
							Compact:       true,
							OnSubmit:      func(string) { addCustomModel() },
						})
					})
					ui.Dynamic(func() {
						PsButton(a, ButtonOptions{
							Label: a.T("btn_add"), Small: true, Variant: BtnPrimary,
							Disabled: strings.TrimSpace(sc.CustomModelDraft.Get()) == "",
							OnClick:  addCustomModel,
						})
					})
				})
			})

			// 5. Compact Flat Hairline-Separated Model List (.ps-prop-model-row)
			ui.Dynamic(func() {
				snap := a.Snapshot.Get()
				uni := sc.Unified.Get()
				ent := findEntry(snap, uni)
				if ent == nil {
					return
				}
				p := a.Palette()
				activeMode := sc.DetailSubTab.Get()
				if !ent.hasImage {
					activeMode = "llm"
				} else if !ent.hasLlm {
					activeMode = "image"
				}
				mq := strings.ToLower(strings.TrimSpace(sc.DetailModelSearch.Get()))

				if activeMode == "image" {
					primary, other := splitProviderImageModels(ent.imageModels, mq)
					if len(primary) == 0 && len(other) == 0 {
						ui.Box().Style(s.Width(s.Fill), s.Padding(18, 12), s.Align(s.Center), s.Justify(s.Center)).Children(func() {
							ui.Text(a.T("settings_empty_models")).Style(s.FontSize(11), s.TextColor(p.TextSubtle))
						})
						return
					}
					renderRow := func(m SerializedModelSummary) {
						mod := m
						ui.Row().Key("im-"+mod.ID).Style(
							s.Width(s.Fill),
							s.MinHeight(30),
							s.Padding(6, 10),
							s.BorderWidth(0, 0, 1, 0),
							s.BorderColor(p.Divider),
							s.Align(s.Center),
							s.Justify(s.SpaceBetween),
							s.Gap(8),
							s.Hover(s.Background(p.CardBgHover)),
							ColorTransition(reduce),
							s.Shrink(0),
						).Children(func() {
							ui.Text(mod.Name).Style(
								s.Grow(1), s.MinWidth(0), s.SingleLine(true),
								s.FontSize(12), s.TextColor(p.Text),
							)
							PsSwitch(a, !mod.Hidden, false, func(bool) {
								a.RPC("models.toggleVisibility", map[string]any{"modelId": mod.ID}, nil, func(error) { sc.reloadUnified(a) })
							})
						})
					}
					for _, m := range primary {
						renderRow(m)
					}
					if len(other) > 0 {
						isOpen := sc.OtherModelsOpen.Get() || mq != ""
						enabledOther := 0
						for _, m := range other {
							if !m.Hidden {
								enabledOther++
							}
						}
						cntLabel := strconv.Itoa(len(other))
						if enabledOther > 0 {
							cntLabel = fmt.Sprintf("%d/%d", enabledOther, len(other))
						}
						renderAccordionHeader(a, "other-models-"+provID, a.T("settings_group_other_models"), cntLabel, isOpen, len(primary) == 0, func() {
							sc.OtherModelsOpen.Set(!sc.OtherModelsOpen.Peek())
						})
						if isOpen {
							for _, m := range other {
								renderRow(m)
							}
						}
					}
					return
				}

				if activeMode == "llm" && ent.llmProv != nil {
					shown := 0
					for _, m := range ent.llmProv.Models {
						lm := m
						if mq != "" && !strings.Contains(strings.ToLower(lm.Label), mq) && !strings.Contains(strings.ToLower(lm.ID), mq) {
							continue
						}
						shown++
						ui.Row().Key("lm-"+lm.ID).Style(
							s.Width(s.Fill),
							s.MinHeight(30),
							s.Padding(6, 10),
							s.BorderWidth(0, 0, 1, 0),
							s.BorderColor(p.Divider),
							s.Align(s.Center),
							s.Justify(s.SpaceBetween),
							s.Gap(8),
							s.Hover(s.Background(p.CardBgHover)),
							ColorTransition(reduce),
							s.Shrink(0),
						).Children(func() {
							ui.Text(lm.Label).Style(
								s.Grow(1), s.MinWidth(0), s.SingleLine(true),
								s.FontSize(12), s.TextColor(p.Text),
							)
							ui.Row().Style(s.Align(s.Center), s.Gap(6), s.Shrink(0)).Children(func() {
								if lm.Removable {
									PsIconButton(a, IconTrash, a.T("btn_delete"), 20, false, func() {
										a.RPC("settings.removeLlmModel", map[string]any{"providerId": provID, "modelId": lm.ID}, nil, func(error) { sc.reloadUnified(a) })
									})
								}
								PsSwitch(a, lm.Enabled, false, func(next bool) {
									a.RPC("settings.setLlmModelEnabled", map[string]any{"providerId": provID, "modelId": lm.ID, "enabled": next}, nil, func(error) { sc.reloadUnified(a) })
								})
							})
						})
					}
					if shown == 0 {
						emptyKey := "settings_empty_models"
						if ent.llmProv.ID == "custom" {
							emptyKey = "settings_empty_custom_models"
						}
						ui.Box().Style(s.Width(s.Fill), s.Padding(18, 12), s.Align(s.Center), s.Justify(s.Center)).Children(func() {
							ui.Text(a.T(emptyKey)).Style(s.FontSize(11), s.TextColor(p.TextSubtle))
						})
					}
				}
			})
		})
	})
}

func splitProviderImageModels(all []SerializedModelSummary, mq string) (primary, other []SerializedModelSummary) {
	hasPrimary := false
	for _, m := range all {
		if !m.DefaultHidden {
			hasPrimary = true
			break
		}
	}
	for _, m := range all {
		if mq != "" && !strings.Contains(strings.ToLower(m.Name), mq) && !strings.Contains(strings.ToLower(m.ID), mq) {
			continue
		}
		if hasPrimary && m.DefaultHidden {
			other = append(other, m)
		} else {
			primary = append(primary, m)
		}
	}
	return primary, other
}

// =========================================================================
// RunningHub Detail Subpage
// =========================================================================

type runningHubBalanceItem struct {
	Label string
	Value string
}

func collectRunningHubBalanceItems(a *AppState, bal *RunningHubBalance) []runningHubBalanceItem {
	if bal == nil {
		return nil
	}
	var items []runningHubBalanceItem
	if v, ok := bal.Points.Value(); ok {
		items = append(items, runningHubBalanceItem{Label: a.T("runninghub_balance_points"), Value: v})
	}
	if v, ok := bal.Coins.Value(); ok {
		items = append(items, runningHubBalanceItem{Label: a.T("runninghub_balance_coins"), Value: v})
	}
	if v, ok := bal.Money.Value(); ok {
		if cur := strings.TrimSpace(bal.Currency); cur != "" {
			v = v + " " + cur
		}
		items = append(items, runningHubBalanceItem{Label: a.T("runninghub_balance_money"), Value: v})
	}
	if v, ok := bal.RunningTasks.Value(); ok {
		items = append(items, runningHubBalanceItem{Label: a.T("runninghub_balance_running_tasks"), Value: v})
	}
	return items
}

func renderRunningHubDetailSubpage(a *AppState, sc *SettingsController) {
	ui.Effect(func() {
		snap := a.Snapshot.Get()
		navNonce := a.SettingsNavNonce.Get()
		if snap == nil {
			return
		}
		sc.autoSaveMu.Lock()
		needsReload := sc.rhLoadedSnap != snap || sc.rhLoadedNonce != navNonce
		if needsReload {
			sc.rhLoadedSnap = snap
			sc.rhLoadedNonce = navNonce
		}
		sc.autoSaveMu.Unlock()
		if needsReload {
			sc.reloadRunningHubState(a)
		}
	})

	findRunningHubEntry := func(snap *HostSnapshot, uni *UnifiedSettingsState, rh *RunningHubState) *providerEntry {
		if snap == nil {
			return nil
		}
		for _, e := range buildProviderEntries(a, snap, uni, rh) {
			if e.id == "runninghub" {
				cp := e
				return &cp
			}
		}
		return nil
	}

	ui.Column().Style(s.Width(s.Fill), s.Height(s.Fill)).Children(func() {
		// Detail Header Bar (.ps-detail-bar)
		ui.Dynamic(func() {
			snap := a.Snapshot.Get()
			if snap == nil {
				return
			}
			uni := sc.Unified.Get()
			rh := sc.RunningHubState.Get()
			ent := findRunningHubEntry(snap, uni, rh)
			enabled := ent != nil && ent.enabled
			hasKey := ent != nil && ent.hasKey
			p := a.Palette()

			ui.Row().Style(
				s.Width(s.Fill), s.Height(34), s.Padding(0, 10, 0, 6),
				s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(6),
				s.Background(p.SectionHeaderBg),
				s.BorderWidth(0, 0, 1, 0), s.BorderColor(p.Divider), s.Shrink(0),
			).Children(func() {
				ui.Row().Style(s.Grow(1), s.MinWidth(0), s.Align(s.Center), s.Gap(6)).Children(func() {
					PsIconButton(a, IconChevronLeft, a.T("settings_back"), 24, false, a.CloseProviderDetail)
					if svg := a.Icons.ProviderIcon("runninghub", p.Dark); svg != nil {
						ui.Image(svg).Style(s.Width(15), s.Height(15), s.Shrink(0))
					}
					ui.Text("RunningHub").Style(s.Grow(1), s.MinWidth(0), s.SingleLine(true), s.FontSize(12), s.FontWeight(s.Semibold), s.TextColor(p.Text))
				})
				PsSwitch(a, enabled, false, func(next bool) {
					if !hasKey && next {
						return
					}
					a.RPC("models.setProviderEnabled", map[string]any{"providerId": "runninghub", "enabled": next}, nil, func(error) {
						sc.reloadUnified(a)
					})
				})
			})
		})

		c := ui.Current()
		reduce := c != nil && c.Preferences().ReduceMotion
		detailScroll := ui.ScrollView().Style(
			s.Width(s.Fill), s.Grow(1), s.MinHeight(0),
			s.Padding(0), s.Gap(0),
		)
		AttachSmoothScroll(detailScroll, "settings-runninghub-detail", reduce)
		detailScroll.Children(func() {
			// 1. Site + API Key + Balance Inspector Block
			ui.Column().Style(
				s.Width(s.Fill),
				s.Padding(10, 10, 12, 10),
				s.Gap(9),
				s.BorderWidth(0, 0, 1, 0),
				s.BorderColor(func() s.Color { return a.Palette().Divider }),
				s.Shrink(0),
			).Children(func() {
				// Site switch
				ui.Dynamic(func() {
					p := a.Palette()
					site := NormalizeRunningHubSite(sc.RunningHubSite.Get())
					ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
						ui.Text(a.T("runninghub_site_label")).Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(p.Text))
						PsRadioButtons(a, []RadioOption{
							{Value: RunningHubSiteCN, Label: a.T("runninghub_site_cn")},
							{Value: RunningHubSiteIntl, Label: a.T("runninghub_site_intl")},
						}, site, false, func(next string) {
							sc.switchRunningHubSite(a, next)
						})
					})
				})

				// API Key label + site-specific external link + stably mounted auto-saving input
				ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
					ui.Dynamic(func() {
						p := a.Palette()
						url := RunningHubAPIKeyURL(sc.RunningHubSite.Get())
						ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(4)).Children(func() {
							ui.Text(a.T("prompt_opt_label_api_key")).Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(p.Text))
							PsIconButton(a, IconExternalLink, url, 18, false, func() {
								a.RPC("app.openExternal", map[string]any{"url": url}, nil, nil)
							})
						})
					})
					PsTextField(a, TextFieldOptions{
						Key:           "runninghub-api-key-input",
						Value:         sc.RunningHubKeyDraft,
						PlaceholderFn: func() string { return a.T("placeholder_api_key") },
						Password:      true,
						OnChange:      func(v string) { sc.scheduleSaveRunningHubKey(a, v) },
						OnBlur:        func(string) { sc.flushRunningHubKey(a) },
						OnSubmit:      func(string) { sc.flushRunningHubKey(a) },
					})
				})

				// Balance (manual refresh; only shows fields with values)
				ui.Dynamic(func() {
					p := a.Palette()
					busy := sc.RunningHubBalanceBusy.Get()
					bal := sc.RunningHubBalance.Get()
					balErr := sc.RunningHubBalanceErr.Get()
					items := collectRunningHubBalanceItems(a, bal)

					ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
						ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(6)).Children(func() {
							ui.Text(a.T("runninghub_balance_label")).Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(p.TextMuted))
							if busy {
								ui.Box().Style(s.Width(20), s.Height(20), s.Align(s.Center), s.Justify(s.Center), s.Shrink(0)).Children(func() {
									PsSpinner(12, p.TextMuted)
								})
							} else {
								PsIconButton(a, IconRefresh, a.T("runninghub_balance_refresh"), 20, false, func() {
									sc.refreshRunningHubBalance(a)
								})
							}
						})
						if len(items) > 0 {
							ui.Row().Style(s.Width(s.Fill), s.Wrap(true), s.Gap(8)).Children(func() {
								for _, it := range items {
									ui.Row().Style(s.Align(s.Center), s.Gap(4), s.Shrink(0)).Children(func() {
										ui.Text(it.Label).Style(s.FontSize(11), s.TextColor(p.TextSubtle), s.SingleLine(true))
										ui.Text(it.Value).Style(s.FontSize(11), s.FontWeight(s.Medium), s.TextColor(p.Text), s.SingleLine(true))
									})
								}
							})
						}
						if balErr != "" {
							ui.Text(balErr).Style(s.Width(s.Fill), s.FontSize(11), s.TextColor(p.DangerText))
						}
					})
				})

				// Feedback status line
				ui.Dynamic(func() {
					fb := sc.RunningHubFeedback.Get()
					if fb == "" {
						return
					}
					p := a.Palette()
					col := p.Success
					if sc.RunningHubFeedbackErr.Get() {
						col = p.DangerText
					}
					ui.Text(fb).Style(s.Width(s.Fill), s.FontSize(11), s.TextColor(col))
				})
			})

			// 2. Apps & Workflows Section Header with Refresh Icon
			ui.Dynamic(func() {
				p := a.Palette()
				rh := sc.RunningHubState.Get()
				var entries []RunningHubEntry
				if rh != nil {
					entries = rh.Entries
				}
				enabledCount := 0
				for _, ent := range entries {
					if ent.Enabled {
						enabledCount++
					}
				}
				refreshing := sc.RunningHubRefreshing.Get()
				ui.Row().Style(
					s.Width(s.Fill),
					s.MinHeight(25),
					s.Padding(4, 10),
					s.Align(s.Center),
					s.Justify(s.SpaceBetween),
					s.Gap(6),
					s.Background(p.SectionHeaderBg),
					s.BorderWidth(0, 0, 1, 0),
					s.BorderColor(p.Border),
					s.Shrink(0),
				).Children(func() {
					ui.Text(a.T("runninghub_entries_title")).Style(
						s.Grow(1), s.MinWidth(0), s.FontSize(11), s.FontWeight(s.Semibold), s.TextColor(p.Text), s.SingleLine(true),
					)
					ui.Row().Style(s.Align(s.Center), s.Gap(6), s.Shrink(0)).Children(func() {
						ui.Text(fmt.Sprintf("%d/%d", enabledCount, len(entries))).Style(s.FontSize(11), s.TextColor(p.TextSubtle), s.SingleLine(true))
						if refreshing {
							ui.Box().Style(s.Width(18), s.Height(18), s.Align(s.Center), s.Justify(s.Center), s.Shrink(0)).Children(func() {
								PsSpinner(11, p.TextMuted)
							})
						} else {
							PsIconButton(a, IconRefresh, a.T("runninghub_entries_refresh"), 18, false, func() {
								sc.refreshRunningHubEntries(a)
							})
						}
					})
				})
			})

			// 3. Add App or Workflow Input Bar (stably mounted so typing never loses focus)
			ui.Row().Style(
				s.Width(s.Fill),
				s.Padding(8, 10, 6, 10),
				s.Gap(6),
				s.Align(s.Center),
				s.BorderWidth(0, 0, 1, 0),
				s.BorderColor(func() s.Color { return a.Palette().Divider }),
				s.Shrink(0),
			).Children(func() {
				ui.Box().Style(s.Grow(1), s.MinWidth(0)).Children(func() {
					PsTextField(a, TextFieldOptions{
						Key:           "runninghub-add-entry-input",
						Value:         sc.RunningHubInputDraft,
						PlaceholderFn: func() string { return a.T("runninghub_input_placeholder") },
						Compact:       true,
						OnSubmit:      func(string) { sc.addRunningHubEntries(a) },
					})
				})
				ui.Dynamic(func() {
					adding := sc.RunningHubAdding.Get()
					PsButton(a, ButtonOptions{
						Label:    a.T("btn_add"),
						Small:    true,
						Variant:  BtnPrimary,
						Loading:  adding,
						Disabled: adding || strings.TrimSpace(sc.RunningHubInputDraft.Get()) == "",
						OnClick:  func() { sc.addRunningHubEntries(a) },
					})
				})
			})

			// 4. Added Entries List
			ui.Dynamic(func() {
				p := a.Palette()
				rh := sc.RunningHubState.Get()
				var entries []RunningHubEntry
				if rh != nil {
					entries = rh.Entries
				}
				if len(entries) == 0 {
					ui.Box().Style(s.Width(s.Fill), s.Padding(18, 12), s.Align(s.Center), s.Justify(s.Center)).Children(func() {
						ui.Text(a.T("runninghub_entries_empty")).Style(s.FontSize(11), s.TextColor(p.TextSubtle))
					})
					return
				}
				for _, item := range entries {
					ent := item
					rowKey := ent.Key
					if rowKey == "" {
						rowKey = ent.Kind + ":" + ent.ID
					}
					displayName := strings.TrimSpace(ent.Name)
					if displayName == "" {
						displayName = strings.TrimSpace(ent.ID)
					}
					if displayName == "" {
						displayName = rowKey
					}
					kindLabel := ""
					switch strings.ToLower(strings.TrimSpace(ent.Kind)) {
					case "app":
						kindLabel = a.T("runninghub_kind_app")
					case "workflow":
						kindLabel = a.T("runninghub_kind_workflow")
					}
					ui.Column().Key("rh-ent-"+rowKey).Style(
						s.Width(s.Fill),
						s.Padding(7, 10),
						s.Gap(4),
						s.BorderWidth(0, 0, 1, 0),
						s.BorderColor(p.Divider),
						s.Hover(s.Background(p.CardBgHover)),
						ColorTransition(reduce),
						s.Shrink(0),
					).Children(func() {
						ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(6)).Children(func() {
							ui.Row().Style(s.Grow(1), s.MinWidth(0), s.Align(s.Center), s.Gap(5)).Children(func() {
								ui.Text(displayName).Style(
									s.Grow(1), s.MinWidth(0), s.SingleLine(true),
									s.FontSize(12), s.TextColor(p.Text),
								)
								if kindLabel != "" {
									ui.Box().Style(
										s.Padding(1, 5), s.Radius(3),
										s.Background(p.Surface),
										s.BorderWidth(1), s.BorderColor(p.Border),
										s.Shrink(0),
									).Children(func() {
										ui.Text(kindLabel).Style(s.FontSize(10), s.TextColor(p.TextSubtle), s.SingleLine(true))
									})
								}
							})
							ui.Row().Style(s.Align(s.Center), s.Gap(4), s.Shrink(0)).Children(func() {
								PsIconButton(a, IconTrash, a.T("btn_delete"), 20, false, func() {
									sc.removeRunningHubEntry(a, ent.Key)
								})
								PsSwitch(a, ent.Enabled, false, func(next bool) {
									sc.toggleRunningHubEntry(a, ent.Key, next)
								})
							})
						})
						if errMsg := strings.TrimSpace(ent.Error); errMsg != "" {
							ui.Text(errMsg).Style(s.Width(s.Fill), s.FontSize(11), s.TextColor(p.DangerText))
						}
					})
				}
			})
		})
	})
}

// =========================================================================
// ComfyUI Detail Subpage
// =========================================================================

func renderComfyDetailSubpage(a *AppState, sc *SettingsController) {
	ui.Column().Style(s.Width(s.Fill), s.Height(s.Fill)).Children(func() {
		ui.Dynamic(func() {
			snap := a.Snapshot.Get()
			if snap == nil {
				return
			}
			p := a.Palette()
			ui.Row().Style(
				s.Width(s.Fill), s.Height(34), s.Padding(0, 10, 0, 6),
				s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(6),
				s.Background(p.SectionHeaderBg),
				s.BorderWidth(0, 0, 1, 0), s.BorderColor(p.Divider), s.Shrink(0),
			).Children(func() {
				ui.Row().Style(s.Align(s.Center), s.Gap(6)).Children(func() {
					PsIconButton(a, IconChevronLeft, a.T("settings_back"), 24, false, a.CloseProviderDetail)
					if svg := a.Icons.ProviderIcon("comfyui", p.Dark); svg != nil {
						ui.Image(svg).Style(s.Width(15), s.Height(15), s.Shrink(0))
					}
					ui.Text("ComfyUI").Style(s.FontSize(12), s.FontWeight(s.Semibold), s.TextColor(p.Text))
				})
				PsSwitch(a, snap.Settings.ComfyConfig.Enabled, false, func(next bool) {
					a.RPC("comfy.saveConfig", map[string]any{"enabled": next, "byUser": true}, nil, func(error) { sc.reloadUnified(a) })
				})
			})
		})

		c := ui.Current()
		reduce := c != nil && c.Preferences().ReduceMotion
		detailScroll := ui.ScrollView().Style(
			s.Width(s.Fill), s.Grow(1), s.MinHeight(0),
			s.Padding(0), s.Gap(0),
		)
		AttachSmoothScroll(detailScroll, "settings-comfy-detail", reduce)
		detailScroll.Children(func() {
			// Inspector Block: Server URL, Token, Actions, Telemetry, Feedback
			ui.Column().Style(
				s.Width(s.Fill),
				s.Padding(10, 10, 12, 10),
				s.Gap(9),
				s.BorderWidth(0, 0, 1, 0),
				s.BorderColor(func() s.Color { return a.Palette().Divider }),
				s.Shrink(0),
			).Children(func() {
				ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
					ui.Text(func() string { return a.T("comfy_server_url") }).Style(s.FontSize(12), s.TextColor(func() s.Color { return a.Palette().TextMuted }))
					PsTextField(a, TextFieldOptions{
						Value:       sc.ComfyURLDraft,
						Placeholder: "http://127.0.0.1:8188",
						OnChange:    func(u string) { sc.scheduleSaveComfyURL(a, u) },
						OnBlur:      func(string) { sc.flushComfyURL(a) },
						OnSubmit:    func(string) { sc.flushComfyURL(a) },
					})
				})
				ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
					ui.Text(func() string { return a.T("comfy_token") }).Style(s.FontSize(12), s.TextColor(func() s.Color { return a.Palette().TextMuted }))
					PsTextField(a, TextFieldOptions{
						Value:         sc.ComfyTokenDraft,
						PlaceholderFn: func() string { return a.T("comfy_placeholder_token") },
						Password:      true,
						OnChange:      func(tok string) { sc.scheduleSaveComfyToken(a, tok) },
						OnBlur:        func(string) { sc.flushComfyToken(a) },
						OnSubmit:      func(string) { sc.flushComfyToken(a) },
					})
				})

				ui.Dynamic(func() {
					snap := a.Snapshot.Get()
					if snap == nil {
						return
					}
					p := a.Palette()
					busy := sc.ComfyBusy.Get()
					ui.Column().Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
						ui.Row().Style(s.Width(s.Fill), s.Wrap(true), s.Gap(6)).Children(func() {
							PsButton(a, ButtonOptions{
								Label: a.T("comfy_btn_test"), Small: true, Variant: BtnSecondary, Disabled: busy,
								OnClick: func() {
									sc.ComfyBusy.Set(true)
									sc.ComfyFeedback.Set("")
									var res ComfyTestResult
									a.RPC("comfy.testConnection", map[string]any{
										"baseUrl": sc.ComfyURLDraft.Peek(),
										"token":   sc.ComfyTokenDraft.Peek(),
									}, &res, func(err error) {
										sc.ComfyBusy.Set(false)
										if err != nil {
											sc.ComfyFeedback.Set(err.Error())
											sc.ComfyFeedbackErr.Set(true)
											return
										}
										lbl := a.T("comfy_status_connected_vanilla")
										if res.BridgeAvailable {
											lbl = a.T("comfy_status_connected_bridge")
										}
										if res.ComfyUIVersion != "" {
											lbl += " · v" + res.ComfyUIVersion
										}
										sc.ComfyFeedback.Set(lbl)
										sc.ComfyFeedbackErr.Set(false)
										sc.reloadUnified(a)
										if tour := a.Tour.Peek(); tour != nil && tour.Flow == "local" && tour.Step == 0 {
											a.Tour.Set(&OnboardingTourState{Flow: "local", Step: 1})
										}
									})
								},
							})
							PsButton(a, ButtonOptions{
								Label: a.T("comfy_btn_sync"), Small: true, Variant: BtnSecondary, Disabled: busy,
								OnClick: func() {
									sc.ComfyBusy.Set(true)
									var res ComfySyncResult
									a.RPC("comfy.syncWorkflows", map[string]any{
										"baseUrl": sc.ComfyURLDraft.Peek(),
										"token":   sc.ComfyTokenDraft.Peek(),
									}, &res, func(err error) {
										sc.ComfyBusy.Set(false)
										if err != nil {
											sc.ComfyFeedback.Set(err.Error())
											sc.ComfyFeedbackErr.Set(true)
											return
										}
										sc.ComfyFeedback.Set(a.T("comfy_status_synced", "count", strconv.Itoa(res.SyncedCount)))
										sc.ComfyFeedbackErr.Set(false)
										sc.reloadUnified(a)
									})
								},
							})
							PsButton(a, ButtonOptions{
								Label: a.T("comfy_btn_import"), Small: true, Variant: BtnSecondary, Disabled: busy,
								OnClick: func() {
									sc.ComfyBusy.Set(true)
									var res ComfyImportResult
									a.RPC("comfy.importJson", nil, &res, func(err error) {
										sc.ComfyBusy.Set(false)
										if err != nil {
											sc.ComfyFeedback.Set(err.Error())
											sc.ComfyFeedbackErr.Set(true)
											return
										}
										if res.ImportedName != "" {
											sc.ComfyFeedback.Set(a.T("comfy_status_imported", "name", res.ImportedName))
											sc.ComfyFeedbackErr.Set(false)
										}
										sc.reloadUnified(a)
									})
								},
							})
							PsButton(a, ButtonOptions{
								Label: a.T("comfy_btn_free_vram"), Small: true, Variant: BtnSecondary, Disabled: busy,
								OnClick: func() {
									sc.ComfyBusy.Set(true)
									a.RPC("comfy.freeMemory", map[string]any{
										"baseUrl": sc.ComfyURLDraft.Peek(),
										"token":   sc.ComfyTokenDraft.Peek(),
									}, nil, func(err error) {
										sc.ComfyBusy.Set(false)
										if err != nil {
											sc.ComfyFeedback.Set(err.Error())
											sc.ComfyFeedbackErr.Set(true)
										} else {
											sc.ComfyFeedback.Set(a.T("comfy_status_vram_freed"))
											sc.ComfyFeedbackErr.Set(false)
										}
									})
								},
							})
						})

						PsCheckbox(a, snap.Settings.ShowComfyTelemetry, a.T("checkbox_show_comfy_telemetry"), false, func(v bool) {
							a.RPC("settings.setShowComfyTelemetry", map[string]any{"enabled": v}, nil, nil)
						})

						if fb := sc.ComfyFeedback.Get(); fb != "" {
							col := p.Success
							if sc.ComfyFeedbackErr.Get() {
								col = p.DangerText
							}
							ui.Text(fb).Style(s.FontSize(11), s.TextColor(col))
						}
					})
				})
			})

			// Workflows Inspector Header & Flat Rows (.ps-prop-wf-row)
			ui.Dynamic(func() {
				snap := a.Snapshot.Get()
				if snap == nil {
					return
				}
				p := a.Palette()
				uni := sc.Unified.Get()
				var records []SerializedComfyWorkflowRecord
				if uni != nil {
					records = uni.ComfyRecords
				}
				enabledCount := 0
				for _, r := range records {
					if r.Enabled {
						enabledCount++
					}
				}
				busy := sc.ComfyBusy.Get()

				renderInspectorHeader(a, a.T("comfy_workflows_title"), fmt.Sprintf("%d/%d", enabledCount, len(records)), "", nil)
				if len(records) == 0 {
					ui.Box().Style(s.Width(s.Fill), s.Padding(18, 12), s.Align(s.Center), s.Justify(s.Center)).Children(func() {
						ui.Text(a.T("comfy_workflows_empty")).Style(s.FontSize(11), s.TextColor(p.TextSubtle))
					})
					return
				}
				for _, r := range records {
					rec := r
					ui.Column().Key("wf-"+rec.ID).Style(
						s.Width(s.Fill), s.Padding(8, 10), s.Gap(7),
						s.BorderWidth(0, 0, 1, 0), s.BorderColor(p.Divider),
						s.Hover(s.Background(p.CardBgHover)),
						ColorTransition(reduce),
						s.Shrink(0),
					).Children(func() {
						ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(8)).Children(func() {
							ui.Text(rec.Name).Style(s.Grow(1), s.MinWidth(0), s.SingleLine(true), s.FontSize(12), s.TextColor(p.Text))
							PsSwitch(a, rec.Enabled, false, func(next bool) {
								a.RPC("comfy.toggleWorkflow", map[string]any{"workflowId": rec.ID, "enabled": next}, nil, func(error) { sc.reloadUnified(a) })
							})
						})
						ui.Row().Style(s.Gap(6), s.Align(s.Center)).Children(func() {
							PsButton(a, ButtonOptions{
								Label: a.T("comfy_btn_preflight"), Small: true, Variant: BtnSecondary, Disabled: busy,
								OnClick: func() {
									sc.ComfyBusy.Set(true)
									var pre ComfyPreflightResult
									a.RPC("comfy.preflight", map[string]any{
										"workflowId": rec.ID,
										"baseUrl":    sc.ComfyURLDraft.Peek(),
										"token":      sc.ComfyTokenDraft.Peek(),
									}, &pre, func(err error) {
										sc.ComfyBusy.Set(false)
										if err != nil {
											a.PushToast("error", err.Error())
											return
										}
										if pre.OK {
											sc.ComfyPreflightRes.Set(nil)
											a.PushToast("success", a.T("comfy_preflight_ok"))
											return
										}
										cp := pre
										sc.ComfyPreflightID.Set(rec.ID)
										sc.ComfyPreflightRes.Set(&cp)
										// Leave overrides unset in auto-save mode so picking any option (including single-option lists) triggers OnChange.
										sc.ComfyOverrides.Set(map[string]string{})
									})
								},
							})
							PsIconButton(a, IconTrash, a.T("btn_delete"), 22, false, func() {
								a.RPC("comfy.deleteWorkflow", map[string]any{"workflowId": rec.ID}, nil, func(error) { sc.reloadUnified(a) })
							})
						})

						if pre := sc.ComfyPreflightRes.Get(); pre != nil && sc.ComfyPreflightID.Get() == rec.ID {
							renderComfyPreflightCard(a, rec.ID, pre, sc.ComfyOverrides, busy, "", func(ov map[string]string) {
								a.RPC("comfy.saveModelOverrides", map[string]any{"workflowId": rec.ID, "overrides": ov}, nil, func(err error) {
									if err != nil {
										a.PushToast("error", a.T("error_save_failed"))
										return
									}
									a.PushToast("success", a.T("comfy_preflight_ok"))
								})
							}, func() { sc.ComfyPreflightRes.Set(nil) })
						}
					})
				}
			})
		})
	})
}

// =========================================================================
// Defaults Tab
// =========================================================================

func renderDefaultsTab(a *AppState, sc *SettingsController) {
	defScroll := ui.ScrollView().Style(
		s.Width(s.Fill), s.Height(s.Fill),
		s.Padding(0), s.Gap(0),
	)
	AttachSmoothScroll(defScroll, "settings-defaults", ui.Current() != nil && ui.Current().Preferences().ReduceMotion)
	defScroll.Children(func() {
		// Default Create Model (stably mounted so live ComfyUI auto-sync updates never close the dropdown)
		ui.Dynamic(func() {
			renderInspectorHeader(a, a.T("label_default_create_model"), "", "", nil)
		})
		ui.Column().Style(
			s.Width(s.Fill), s.Padding(10, 10, 12, 10), s.Gap(8),
			s.BorderWidth(0, 0, 1, 0), s.BorderColor(func() s.Color { return a.Palette().Divider }), s.Shrink(0),
		).Children(func() {
			PsSelect(a, SelectOptions{
				Key: "settings-default-model-select",
				ValueFn: func() string {
					if snap := a.Snapshot.Get(); snap != nil {
						return snap.Settings.DefaultModelID
					}
					return ""
				},
				OptionsFn: func() []SelectOption {
					snap := a.Snapshot.Get()
					if snap == nil {
						return nil
					}
					opts := make([]SelectOption, 0, len(snap.VisibleModels))
					for _, m := range snap.VisibleModels {
						opts = append(opts, SelectOption{Value: m.ID, Label: m.Name, Group: m.Provider, ProviderID: m.ProviderID})
					}
					return opts
				},
				Searchable:     true,
				ShowGroupPills: true,
				OnOpen:         func() { a.TriggerComfyAutoSyncOnDropdownOpen() },
				OnChange: func(id string) {
					a.RPC("models.setDefault", map[string]any{"modelId": id}, nil, nil)
				},
			})
		})

		ui.Dynamic(func() {
			snap := a.Snapshot.Get()
			if snap == nil {
				return
			}
			renderDefaultsTabBody(a, sc, snap)
		})
	})
}

func renderDefaultsTabBody(a *AppState, sc *SettingsController, snap *HostSnapshot) {
	p := a.Palette()
	st := snap.Settings
	uni := sc.Unified.Get()

	// Prompt Optimization section
		renderInspectorHeader(a, a.T("settings_section_prompt_polish"), "", a.T("settings_manage_providers"), func() {
			a.SettingsFilter.Set(FilterLLM)
			a.SelectSettingsTab(SettingsTabProviders)
		})
		ui.Column().Style(
			s.Width(s.Fill), s.Padding(10, 10, 12, 10), s.Gap(9),
			s.BorderWidth(0, 0, 1, 0), s.BorderColor(p.Divider), s.Shrink(0),
		).Children(func() {
			cfg := st.PromptOptimization.Config
			if uni != nil {
				cfg = uni.PromptOptConfig
			}
			activeVal := "none"
			if cfg.ProviderID == "auto" {
				activeVal = "auto"
			} else if cfg.ProviderID != "" && cfg.ProviderID != "none" && cfg.ModelID != "" {
				activeVal = cfg.ProviderID + "::" + cfg.ModelID
			}

			llmOpts := []SelectOption{
				{Value: "none", Label: a.T("prompt_opt_provider_none")},
				{Value: "auto", Label: a.T("prompt_opt_provider_auto")},
			}
			if uni != nil {
				for _, lp := range uni.LlmProviders {
					if !lp.Enabled || !lp.HasKey {
						continue
					}
					for _, m := range lp.Models {
						if !m.Enabled {
							continue
						}
						llmOpts = append(llmOpts, SelectOption{
							Value: lp.ID + "::" + m.ID, Label: m.Label, Group: lp.DisplayName, ProviderID: lp.ID,
						})
					}
				}
			}

			ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
				ui.Text(a.T("prompt_opt_label_model")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
				PsSelect(a, SelectOptions{
					Value: activeVal, Options: llmOpts, Searchable: true,
					OnChange: func(v string) {
						if v == "none" || v == "auto" {
							a.RPC("promptOpt.saveConfig", map[string]any{"providerId": v, "modelId": ""}, nil, func(error) { sc.reloadUnified(a) })
							return
						}
						parts := strings.SplitN(v, "::", 2)
						if len(parts) == 2 {
							a.RPC("promptOpt.saveConfig", map[string]any{"providerId": parts[0], "modelId": parts[1]}, nil, func(error) { sc.reloadUnified(a) })
						}
					},
				})
			})

			if activeVal == "none" && st.PromptOptimization.RecommendedCandidate != nil {
				rec := st.PromptOptimization.RecommendedCandidate
				ui.Row().Style(
					s.Width(s.Fill), s.Padding(6, 8), s.Radius(4),
					s.Background(p.Surface), s.BorderWidth(1), s.BorderColor(p.Border),
					s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(6),
				).Children(func() {
					ui.Text(a.T("prompt_opt_recommended_pick", "provider", rec.ProviderName, "model", rec.ModelLabel)).
						Style(s.Grow(1), s.MinWidth(0), s.SingleLine(true), s.FontSize(11), s.TextColor(p.Text))
					PsButton(a, ButtonOptions{
						Label: a.T("prompt_opt_btn_use_recommended"), Small: true, Variant: BtnPrimary,
						OnClick: func() {
							a.RPC("promptOpt.saveConfig", map[string]any{"providerId": rec.ProviderID, "modelId": rec.ModelID}, nil, func(error) { sc.reloadUnified(a) })
						},
					})
				})
			}

			effort := cfg.ReasoningEffort
			if effort == "" {
				effort = "medium"
			}
			ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
				ui.Text(a.T("prompt_opt_label_reasoning")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
				PsRadioButtons(a, []RadioOption{
					{Value: "off", Label: a.T("prompt_opt_reasoning_off")},
					{Value: "low", Label: a.T("prompt_opt_reasoning_low")},
					{Value: "medium", Label: a.T("prompt_opt_reasoning_medium")},
					{Value: "high", Label: a.T("prompt_opt_reasoning_high")},
				}, effort, false, func(v string) {
					a.RPC("promptOpt.saveConfig", map[string]any{"reasoningEffort": v}, nil, func(error) { sc.reloadUnified(a) })
				})
			})

			PsCheckbox(a, cfg.IncludeVisualContext, a.T("prompt_opt_checkbox_visual"), false, func(v bool) {
				a.RPC("promptOpt.saveConfig", map[string]any{"includeVisualContext": v}, nil, func(error) { sc.reloadUnified(a) })
			})
		})

		// Prompt Presets section
		renderInspectorHeader(a, a.T("settings_section_prompt_presets"), "", "", nil)
		ui.Column().Style(
			s.Width(s.Fill), s.Padding(10, 10, 12, 10), s.Gap(8), s.Shrink(0),
		).Children(func() {
			clickAction := NormalizePromptPresetClickAction(st.PromptPresetClickAction)
			ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
				ui.Text(a.T("label_prompt_preset_click_action")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
				PsRadioButtons(a, []RadioOption{
					{Value: "replace", Label: a.T("option_prompt_preset_replace")},
					{Value: "insert", Label: a.T("option_prompt_preset_insert")},
				}, clickAction, false, func(v string) {
					a.RPC("settings.setPromptPresetClickAction", map[string]any{"action": v}, nil, nil)
				})
			})
		})
}

// =========================================================================
// General Preferences Tab
// =========================================================================

func renderGeneralTab(a *AppState, sc *SettingsController) {
	ui.Dynamic(func() {
		snap := a.Snapshot.Get()
		if snap == nil {
			return
		}
		renderGeneralTabBody(a, sc, snap)
	})
}

func renderGeneralTabBody(a *AppState, sc *SettingsController, snap *HostSnapshot) {
	p := a.Palette()
	st := snap.Settings

	genScroll := ui.ScrollView().Style(
		s.Width(s.Fill), s.Height(s.Fill),
		s.Padding(0), s.Gap(0),
	)
	AttachSmoothScroll(genScroll, "settings-general", ui.Current() != nil && ui.Current().Preferences().ReduceMotion)
	genScroll.Children(func() {
		// 1. Appearance & Display
		renderInspectorHeader(a, a.T("settings_section_appearance"), "", "", nil)
		ui.Column().Style(
			s.Width(s.Fill), s.Padding(10, 10, 12, 10), s.Gap(9),
			s.BorderWidth(0, 0, 1, 0), s.BorderColor(p.Divider), s.Shrink(0),
		).Children(func() {
			ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
				ui.Text(a.T("label_language")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
				PsSelect(a, SelectOptions{
					Value: st.Language,
					Options: []SelectOption{
						{Value: "zh", Label: "简体中文"},
						{Value: "en", Label: "English"},
					},
					OnChange: func(lang string) {
						a.RPC("app.setLanguage", map[string]any{"lang": lang}, nil, nil)
					},
				})
			})
			PsCheckbox(a, st.ShowPriceEstimate, a.T("checkbox_show_price_estimate"), false, func(v bool) {
				a.RPC("settings.setShowPriceEstimate", map[string]any{"enabled": v}, nil, nil)
			})
			exitLbl := "随 Photoshop 退出自动关闭"
			if a.Lang() == "en" {
				exitLbl = "Close when Photoshop exits"
			}
			PsCheckbox(a, a.ExitWithPhotoshop.Get(), exitLbl, false, func(v bool) {
				a.SetExitWithPhotoshop(v)
			})
		})

		// 2. Canvas & Placement
		renderInspectorHeader(a, a.T("settings_section_canvas_placement"), "", "", nil)
		ui.Column().Style(
			s.Width(s.Fill), s.Padding(10, 10, 12, 10), s.Gap(9),
			s.BorderWidth(0, 0, 1, 0), s.BorderColor(p.Divider), s.Shrink(0),
		).Children(func() {
			PsCheckbox(a, st.AdjustRatio, a.T("checkbox_adjust_ratio"), false, func(v bool) {
				a.RPC("settings.setAdjustRatio", map[string]any{"enabled": v}, nil, nil)
			})
			PsCheckbox(a, st.AutoAlignment, a.T("checkbox_auto_alignment"), false, func(v bool) {
				a.RPC("settings.setAutoAlignment", map[string]any{"enabled": v}, nil, nil)
			})
			PsCheckbox(a, st.ColorCorrection, a.T("checkbox_color_correction"), false, func(v bool) {
				a.RPC("settings.setColorCorrection", map[string]any{"enabled": v}, nil, nil)
			})

			ui.Column().Style(s.Width(s.Fill), s.Gap(5)).Children(func() {
				ui.Text(a.T("label_ratio_presets")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
				ui.Row().Style(s.Width(s.Fill), s.Wrap(true), s.Gap(4)).Children(func() {
					for _, r := range st.RatioPresets {
						ratio := r
						ui.Row().Key("rp-"+ratio).Style(
							s.Height(22), s.Padding(0, 6), s.Radius(4), s.Gap(4), s.Align(s.Center),
							s.Background(p.Surface), s.BorderWidth(1), s.BorderColor(p.Border),
						).Children(func() {
							ui.Text(ratio).Style(s.FontSize(11), s.TextColor(p.Text))
							PsIconButton(a, IconX, a.T("btn_delete"), 16, false, func() {
								var next []string
								for _, item := range st.RatioPresets {
									if item != ratio {
										next = append(next, item)
									}
								}
								a.RPC("settings.saveRatioPresets", map[string]any{"presets": next}, nil, nil)
							})
						})
					}
				})
				addRatioPreset := func() {
					v := strings.TrimSpace(sc.NewRatioDraft.Peek())
					if v == "" {
						return
					}
					sc.NewRatioDraft.Set("")
					next := append(append([]string(nil), st.RatioPresets...), v)
					a.RPC("settings.saveRatioPresets", map[string]any{"presets": next}, nil, nil)
				}
				ui.Row().Style(s.Width(s.Fill), s.Gap(6), s.Align(s.Center)).Children(func() {
					ui.Box().Style(s.Grow(1), s.MinWidth(0)).Children(func() {
						PsTextField(a, TextFieldOptions{
							Value:       sc.NewRatioDraft,
							Placeholder: a.T("placeholder_new_ratio"),
							Compact:     true,
							OnSubmit:    func(string) { addRatioPreset() },
						})
					})
					PsButton(a, ButtonOptions{
						Label:   a.T("btn_add"),
						Small:   true,
						Variant: BtnPrimary,
						OnClick: addRatioPreset,
					})
					PsButton(a, ButtonOptions{
						Label: a.T("btn_reset"), Small: true, Variant: BtnSecondary,
						OnClick: func() { a.RPC("settings.resetRatioPresets", nil, nil, nil) },
					})
				})
			})
		})

		// 3. Task History & Cache
		renderInspectorHeader(a, a.T("settings_section_tasks_cache"), "", "", nil)
		ui.Column().Style(
			s.Width(s.Fill), s.Padding(10, 10, 12, 10), s.Gap(9),
			s.BorderWidth(0, 0, 1, 0), s.BorderColor(p.Divider), s.Shrink(0),
		).Children(func() {
			usedMB := int((snap.HistoryHealth.CacheBytes + (1<<20 - 1)) / (1 << 20))
			ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
				ui.Text(a.T("history_cache_usage", "size", strconv.Itoa(usedMB))).Style(s.FontSize(12), s.TextColor(p.TextMuted))
				PsSelect(a, SelectOptions{
					Value: strconv.Itoa(st.TaskHistoryCacheLimitMb),
					Options: []SelectOption{
						{Value: "256", Label: "256 MB"}, {Value: "512", Label: "512 MB"},
						{Value: "1024", Label: "1024 MB"}, {Value: "2048", Label: "2048 MB"}, {Value: "4096", Label: "4096 MB"},
					},
					OnChange: func(v string) {
						if mb, err := strconv.Atoi(v); err == nil {
							a.RPC("settings.setTaskHistoryCacheLimitMb", map[string]any{"mb": mb}, nil, nil)
						}
					},
				})
			})
			PsCheckbox(a, st.PersistTaskHistory, a.T("checkbox_persist_task_history"), false, func(v bool) {
				a.RPC("settings.setTaskHistoryPersistence", map[string]any{"enabled": v}, nil, nil)
			})
			if st.PersistTaskHistory {
				ui.Column().Style(s.Width(s.Fill), s.Gap(4)).Children(func() {
					ui.Text(a.T("label_task_history_retention")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
					PsSelect(a, SelectOptions{
						Value: strconv.Itoa(st.TaskHistoryRetentionHours),
						Options: []SelectOption{
							{Value: "1", Label: a.T("option_retention_1h")},
							{Value: "6", Label: a.T("option_retention_6h")},
							{Value: "12", Label: a.T("option_retention_12h")},
							{Value: "24", Label: a.T("option_retention_24h")},
							{Value: "72", Label: a.T("option_retention_3d")},
							{Value: "168", Label: a.T("option_retention_7d")},
							{Value: "720", Label: a.T("option_retention_30d")},
						},
						OnChange: func(v string) {
							if h, err := strconv.Atoi(v); err == nil {
								a.RPC("settings.setTaskHistoryRetentionHours", map[string]any{"hours": h}, nil, nil)
							}
						},
					})
				})
			}
		})

		// 4. About & Updates
		renderInspectorHeader(a, a.T("settings_section_about_update"), "", "", nil)
		ui.Column().Style(
			s.Width(s.Fill), s.Padding(10, 10, 12, 10), s.Gap(8), s.Shrink(0),
		).Children(func() {
			ui.Text(fmt.Sprintf("%s · v%s", a.T("update_current_version"), snap.PluginVersion)).
				Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(p.Text))
			ui.Row().Style(s.Width(s.Fill), s.Wrap(true), s.Gap(6)).Children(func() {
				chkLbl := a.T("update_btn_check")
				if sc.CheckingUpdate.Get() {
					chkLbl = a.T("update_btn_checking")
				}
				PsButton(a, ButtonOptions{
					Label: chkLbl, Small: true, Variant: BtnSecondary, Disabled: sc.CheckingUpdate.Get(),
					OnClick: func() {
						sc.CheckingUpdate.Set(true)
						var res struct {
							HasUpdate     bool   `json:"hasUpdate"`
							LatestVersion string `json:"latestVersion"`
						}
						a.RPC("update.check", map[string]any{"silent": false, "force": true}, &res, func(err error) {
							sc.CheckingUpdate.Set(false)
							if err != nil {
								sc.UpdateFeedback.Set(a.T("update_status_failed", "reason", err.Error()))
								sc.UpdateFeedbackErr.Set(true)
							} else if res.HasUpdate {
								sc.UpdateFeedback.Set(a.T("update_status_available", "version", res.LatestVersion))
								sc.UpdateFeedbackErr.Set(false)
							} else {
								sc.UpdateFeedback.Set(a.T("update_status_latest"))
								sc.UpdateFeedbackErr.Set(false)
							}
						})
					},
				})
				PsButton(a, ButtonOptions{
					Label: a.T("update_btn_website"), Small: true, Variant: BtnSecondary,
					OnClick: func() { a.RPC("app.openExternal", map[string]any{"url": "https://henjicc.com/t/henji-ai-ps/"}, nil, nil) },
				})
				PsButton(a, ButtonOptions{
					Label: a.T("onboarding_btn_reopen"), Small: true, Variant: BtnSecondary,
					OnClick: func() {
						a.SurfaceSlideDir.Set(-1)
						a.ShowSettings.Set(false)
						a.SettingsProviderID.Set("")
						a.Tour.Set(nil)
						a.ManualOnboarding.Set(true)
					},
				})
				PsButton(a, ButtonOptions{
					Label: a.T("diagnostics_btn_copy"), Small: true, Variant: BtnSecondary, Disabled: sc.CopyingDiag.Get(),
					OnClick: func() {
						sc.CopyingDiag.Set(true)
						var res struct {
							Count int `json:"count"`
						}
						a.RPC("diagnostics.copyLog", nil, &res, func(err error) {
							sc.CopyingDiag.Set(false)
							if err != nil {
								sc.UpdateFeedback.Set(a.T("diagnostics_copy_failed"))
								sc.UpdateFeedbackErr.Set(true)
							} else {
								sc.UpdateFeedback.Set(a.T("diagnostics_copy_ok", "count", strconv.Itoa(res.Count)))
								sc.UpdateFeedbackErr.Set(false)
							}
						})
					},
				})
			})

			if snap.UpdateState.HasUpdate && snap.UpdateState.LatestVersion != "" {
				ui.Column().Style(
					s.Width(s.Fill), s.Padding(7, 9), s.Gap(5), s.Radius(4),
					s.Background(p.Surface), s.BorderWidth(1), s.BorderColor(p.Accent.Alpha(0.5)),
				).Children(func() {
					ui.Text(a.T("update_status_available", "version", snap.UpdateState.LatestVersion)).
						Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(p.Accent))
					if notes := strings.TrimSpace(snap.UpdateState.Notes); notes != "" {
						if runes := []rune(notes); len(runes) > 180 {
							notes = string(runes[:180]) + "…"
						}
						ui.Text(notes).Style(s.FontSize(11), s.TextColor(p.TextMuted))
					}
					ui.Row().Style(s.Gap(6)).Children(func() {
						PsButton(a, ButtonOptions{
							Label: a.T("update_btn_download"), Small: true, Variant: BtnPrimary,
							OnClick: func() { a.RPC("app.openExternal", map[string]any{"url": snap.UpdateState.DownloadURL}, nil, nil) },
						})
						if snap.UpdateState.IgnoredVersion != snap.UpdateState.LatestVersion {
							PsButton(a, ButtonOptions{
								Label: a.T("update_btn_ignore"), Small: true, Variant: BtnSecondary,
								OnClick: func() { a.RPC("update.ignoreVersion", map[string]any{"version": snap.UpdateState.LatestVersion}, nil, nil) },
							})
						}
					})
				})
			}

			if snap.UpdateState.ComfyNode != nil && snap.UpdateState.ComfyNode.HasUpdate {
				ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween)).Children(func() {
					ui.Text(a.T("update_node_available", "version", snap.UpdateState.ComfyNode.LatestVersion)).
						Style(s.FontSize(11), s.TextColor(p.Warning))
					PsButton(a, ButtonOptions{
						Label: a.T("update_btn_download"), Small: true, Variant: BtnSecondary,
						OnClick: func() {
							u := snap.UpdateState.ComfyNode.ReleaseURL
							if u == "" {
								u = "https://henjicc.com/t/henji-ai-ps/#comfyui"
							}
							a.RPC("app.openExternal", map[string]any{"url": u}, nil, nil)
						},
					})
				})
			}

			if fb := sc.UpdateFeedback.Get(); fb != "" {
				col := p.TextMuted
				if sc.UpdateFeedbackErr.Get() {
					col = p.DangerText
				}
				ui.Text(fb).Style(s.FontSize(11), s.TextColor(col))
			}

			ui.Text(a.T("about_author_license")).Style(s.FontSize(11), s.TextColor(p.TextSubtle))
			ui.Row().Style(s.Gap(8)).Children(func() {
				for _, link := range []struct{ key, url string }{
					{"about_link_homepage", "https://henjicc.com/"},
					{"about_link_github", "https://github.com/henjicc/henji-ai-ps"},
					{"about_link_bilibili", "https://space.bilibili.com/39337803"},
				} {
					l := link
					PsButton(a, ButtonOptions{
						Label: a.T(l.key), Small: true, Variant: BtnQuiet,
						OnClick: func() { a.RPC("app.openExternal", map[string]any{"url": l.url}, nil, nil) },
					})
				}
			})
		})
	})
}
