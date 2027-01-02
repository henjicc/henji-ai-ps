package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const (
	defaultWakeTimeout      = 5 * time.Second
	defaultStartupGrace     = 60 * time.Second
	defaultTakeoverExitWait = 2 * time.Second
	instanceProtocolVersion = 2

	instancePhaseStarting = "starting"
	instancePhaseReady    = "ready"
)

// instanceState records identity metadata of the active companion instance so a
// second launch can safely verify process identity before terminating a hung process.
type instanceState struct {
	PID        int    `json:"pid"`
	CreateTime uint64 `json:"createTime,omitempty"`
	StartSec   int64  `json:"startSec,omitempty"`
	StartUsec  int32  `json:"startUsec,omitempty"`
	StartedAt  int64  `json:"startedAt,omitempty"`
	ExePath    string `json:"exePath,omitempty"`
	Phase      string `json:"phase,omitempty"`
	Protocol   int    `json:"protocol"`
}

// claimResult describes the outcome of attempting to claim the single-instance lock.
type claimResult struct {
	Claimed     bool
	TookOverPID int
	AlertShown  bool
	Detail      string
}

func writeInstanceStateAtomic(path string, st instanceState) error {
	if strings.TrimSpace(path) == "" {
		return nil
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	raw, err := json.Marshal(st)
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".companion-instance-*")
	if err != nil {
		return os.WriteFile(path, raw, 0o600)
	}
	tmpPath := tmp.Name()
	_, werr := tmp.Write(raw)
	cerr := tmp.Close()
	if werr != nil || cerr != nil {
		_ = os.Remove(tmpPath)
		return werr
	}
	if err := os.Rename(tmpPath, path); err != nil {
		_ = os.Remove(tmpPath)
		return os.WriteFile(path, raw, 0o600)
	}
	return nil
}

func readInstanceState(path string) (instanceState, error) {
	var st instanceState
	raw, err := os.ReadFile(path)
	if err != nil {
		return st, err
	}
	if err := json.Unmarshal(raw, &st); err != nil {
		return st, err
	}
	return st, nil
}
