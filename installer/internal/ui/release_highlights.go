package ui

import "github.com/henjicc/henji-ai-ps/installer/internal/companionsync"

type releaseHighlightItem struct {
	Title         string
	Desc          string
	Notice        string
	ActionLabel   string
	ActionTab     string
	ActionSection string
	Scene         func(*App)
}

type releaseHighlights struct {
	Version string
	Items   []releaseHighlightItem
}

// currentReleaseHighlights defines the minor-update dialog content for the current PATCH release.
// Update this single struct when shipping a PATCH > 0 release.
var currentReleaseHighlights = releaseHighlights{
	Version: "0.4.2",
	Items: []releaseHighlightItem{
		{
			Title:         "新增支持 RunningHub",
			Desc:          "填入 API Key，粘贴应用或工作流链接即可使用，国内站和国际站都支持。",
			Notice:        "还没有经过实际出图测试，欢迎大家试用，遇到问题请及时反馈。",
			ActionLabel:   "去配置",
			ActionTab:     "services",
			ActionSection: "prov:" + companionsync.RunningHubProviderID,
			Scene:         (*App).renderWhatsNewSceneRunningHub,
		},
	},
}
