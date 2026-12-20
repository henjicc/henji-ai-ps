//go:build !windows && !darwin

package psdeploy

func IsElevated() bool { return false }

func ExecutePlanWithElevation(plan OpPlan, payload PayloadSource, _ bool) ([]OpResult, error) {
	if payload.DistDir != "" && plan.DistDir == "" {
		plan.DistDir = payload.DistDir
	}
	return ExecutePlan(plan)
}
