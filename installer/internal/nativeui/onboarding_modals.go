package nativeui

import (
	"fmt"
	"strings"

	s "github.com/egoist/mygo/style"
	"github.com/egoist/mygo/ui"
)

// RenderOnboardingView renders the first-run welcome view matching AiGenApp.tsx.
func RenderOnboardingView(a *AppState) {
	ui.Dynamic(func() {
		renderOnboardingViewBody(a)
	})
}

func renderOnboardingViewBody(a *AppState) {
	snap := a.Snapshot.Get()
	if snap == nil {
		return
	}
	p := a.Palette()

	ui.Column().Style(
		s.Width(s.Fill), s.Height(s.Fill), s.Padding(20, 16),
		s.Justify(s.Center), s.Align(s.Center), s.Gap(16),
	).Children(func() {
		// Brand hero
		ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Gap(10)).Children(func() {
			ui.Box().Style(
				s.Width(40), s.Height(40), s.Radius(10), s.Background(p.BallBg),
				s.Align(s.Center), s.Justify(s.Center), s.Shrink(0),
			).Children(func() {
				if a.Icons.BrandMark != nil {
					ui.Image(a.Icons.BrandMark).Fit(ui.Contain).Style(s.Width(24), s.Height(24))
				}
			})
			ui.Column().Style(s.Grow(1), s.MinWidth(0), s.Gap(2)).Children(func() {
				ui.Text(a.T("onboarding_title")).Style(s.FontSize(14), s.FontWeight(s.Semibold), s.TextColor(p.Text))
				ui.Text(a.T("onboarding_subtitle")).Style(s.FontSize(11), s.TextColor(p.TextMuted))
			})
		})

		// Entry cards: Cloud API & Local ComfyUI
		ui.Column().Style(s.Width(s.Fill), s.Gap(8)).Children(func() {
			renderCard := func(icon IconName, iconBg, iconFg s.Color, title, desc string, accent bool, onClick func()) {
				border := p.Border
				if accent {
					border = p.Accent.Alpha(0.55)
				}
				card := ui.Row().Style(
					s.Width(s.Fill), s.Padding(10, 12), s.Radius(7), s.Gap(10),
					s.Background(p.CardBg), s.BorderWidth(1), s.BorderColor(border),
					s.Align(s.Center), s.Cursor(s.CursorPointer),
					s.Hover(s.Background(p.SurfaceHover)),
				)
				card.OnClick(onClick)
				card.Children(func() {
					ui.Box().Style(
						s.Width(34), s.Height(34), s.Radius(8), s.Background(iconBg),
						s.Align(s.Center), s.Justify(s.Center), s.Shrink(0),
					).Children(func() {
						if svg := a.Icons.Get(icon); svg != nil {
							ui.Icon(svg).Style(s.Width(18), s.Height(18), s.TextColor(iconFg))
						}
					})
					ui.Column().Style(s.Grow(1), s.MinWidth(0), s.Gap(2)).Children(func() {
						ui.Text(title).Style(s.FontSize(12), s.FontWeight(s.Medium), s.TextColor(p.Text))
						ui.Text(desc).Style(s.FontSize(11), s.TextColor(p.TextMuted))
					})
					if svg := a.Icons.Get(IconChevronRight); svg != nil {
						ui.Icon(svg).Style(s.Width(14), s.Height(14), s.TextColor(p.TextSubtle), s.Shrink(0))
					}
				})
			}

			renderCard(
				IconCloud, s.RGBA(20, 115, 230, 0.16), p.BrandCyan,
				a.T("onboarding_cloud_title"), a.T("onboarding_cloud_desc"), true,
				func() {
					a.DismissOnboarding()
					a.OpenSettings(SettingsTabProviders, FilterImage, "cloud")
				},
			)
			renderCard(
				IconComfy, s.RGBA(52, 211, 153, 0.16), p.Success,
				a.T("onboarding_local_title"), a.T("onboarding_local_desc"), false,
				func() {
					a.DismissOnboarding()
					a.OpenSettings(SettingsTabProviders, FilterLocal, "local")
				},
			)
		})

		// Footer links: Installer & Skip
		ui.Row().Style(s.Align(s.Center), s.Gap(10)).Children(func() {
			PsButton(a, ButtonOptions{
				Label: a.T("onboarding_installer_action"), Small: true, Variant: BtnQuiet,
				OnClick: func() {
					a.RPC("app.openExternal", map[string]any{"url": snap.UpdateState.DownloadURL}, nil, nil)
				},
			})
			ui.Text("·").Style(s.FontSize(11), s.TextColor(p.TextSubtle))
			PsButton(a, ButtonOptions{
				Label: a.T("onboarding_btn_later"), Small: true, Variant: BtnQuiet,
				OnClick: a.DismissOnboarding,
			})
		})
	})
}

// RenderTourOverlay renders the compact 3-step setup guide bubble during onboarding flow.
func RenderTourOverlay(a *AppState) {
	ui.Dynamic(func() {
		renderTourOverlayBody(a)
	})
}

func renderTourOverlayBody(a *AppState) {
	tour := a.Tour.Get()
	snap := a.Snapshot.Get()
	if tour == nil || snap == nil || a.ShowPromptOptSetup.Get() || snap.EraseState.Active || snap.EraseState.AdjustingSelection {
		return
	}
	p := a.Palette()

	msg := ""
	prevLbl := a.T("onboarding_tour_prev")
	nextLbl := a.T("onboarding_tour_next")
	if tour.Step == 0 {
		prevLbl = a.T("onboarding_tour_back_guide")
	}
	if tour.Step == 2 {
		nextLbl = a.T("onboarding_tour_done")
	}

	if tour.Flow == "cloud" {
		switch tour.Step {
		case 0:
			msg = a.T("onboarding_tour_cloud_1")
		case 1:
			if a.ShowSettings.Get() && a.SettingsProviderID.Get() != "" && a.SettingsProviderID.Get() != "comfyui" {
				msg = a.T("onboarding_tour_cloud_2_detail")
			} else {
				msg = a.T("onboarding_tour_cloud_2_close")
			}
		default:
			msg = a.T("onboarding_tour_cloud_3")
		}
	} else {
		switch tour.Step {
		case 0:
			msg = a.T("onboarding_tour_local_1")
		case 1:
			msg = a.T("onboarding_tour_local_2")
		default:
			msg = a.T("onboarding_tour_local_3")
		}
	}

	ui.Column().Style(
		s.Position(s.Absolute),
		s.Left(10), s.Right(10), s.Bottom(12),
		s.Padding(9, 11), s.Gap(8), s.Radius(7),
		s.Background(p.MenuBg), s.BorderWidth(1), s.BorderColor(p.BrandCyan.Alpha(0.65)),
		s.Shadow(FloatingShadowLayers(p)), s.ZIndex(70),
	).Children(func() {
		ui.Row().Style(s.Width(s.Fill), s.Align(s.Center), s.Justify(s.SpaceBetween), s.Gap(6)).Children(func() {
			ui.Text(fmt.Sprintf("%d/3", tour.Step+1)).Style(
				s.Padding(1, 6), s.Radius(4), s.FontSize(10), s.FontWeight(s.Semibold),
				s.Background(p.AccentSoft), s.TextColor(p.BrandCyan), s.Shrink(0),
			)
			ui.Text(msg).Style(s.Grow(1), s.MinWidth(0), s.FontSize(11), s.TextColor(p.Text))
			PsIconButton(a, IconX, a.T("btn_close"), 18, false, func() { a.Tour.Set(nil) })
		})
		ui.Row().Style(s.Width(s.Fill), s.Justify(s.End), s.Gap(6)).Children(func() {
			PsButton(a, ButtonOptions{
				Label: prevLbl, Small: true, Variant: BtnSecondary,
				OnClick: func() {
					if tour.Step == 0 {
						a.SurfaceSlideDir.Set(-1)
						a.ShowSettings.Set(false)
						a.SettingsProviderID.Set("")
						a.Tour.Set(nil)
						a.ManualOnboarding.Set(true)
						return
					}
					nextStep := tour.Step - 1
					a.SettingsTab.Set(SettingsTabProviders)
					if tour.Flow == "local" {
						a.SettingsFilter.Set(FilterLocal)
						a.OpenProviderDetail("comfyui")
					} else {
						a.SettingsFilter.Set(FilterImage)
						a.CloseProviderDetail()
					}
					a.SurfaceSlideDir.Set(1)
					a.ShowSettings.Set(true)
					a.Tour.Set(&OnboardingTourState{Flow: tour.Flow, Step: nextStep})
				},
			})
			PsButton(a, ButtonOptions{
				Label: nextLbl, Small: true, Variant: BtnPrimary,
				OnClick: func() {
					if tour.Step == 0 {
						if tour.Flow == "local" {
							a.OpenProviderDetail("comfyui")
							a.SurfaceSlideDir.Set(1)
							a.ShowSettings.Set(true)
						}
						a.Tour.Set(&OnboardingTourState{Flow: tour.Flow, Step: 1})
					} else if tour.Step == 1 {
						a.SurfaceSlideDir.Set(-1)
						a.ShowSettings.Set(false)
						a.SettingsProviderID.Set("")
						a.SelectTab(TabCreate)
						a.Tour.Set(&OnboardingTourState{Flow: tour.Flow, Step: 2})
					} else {
						a.Tour.Set(nil)
					}
				},
			})
		})
	})
}

// RenderAppModals renders Prompt Optimization Setup & New Version Update popups.
func RenderAppModals(a *AppState) {
	ui.Dynamic(func() {
		renderAppModalsBody(a)
	})
}

func renderAppModalsBody(a *AppState) {
	snap := a.Snapshot.Get()
	if snap == nil {
		return
	}
	p := a.Palette()

	if a.ShowPromptOptSetup.Get() {
		PsModalBackdrop(a, func() { a.ShowPromptOptSetup.Set(false) }, func() {
			ui.Text(a.T("prompt_opt_setup_title")).Style(s.FontSize(13), s.FontWeight(s.Semibold), s.TextColor(p.Text))
			ui.Text(a.T("prompt_opt_setup_desc")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
			ui.Row().Style(s.Width(s.Fill), s.Justify(s.End), s.Gap(6)).Children(func() {
				PsButton(a, ButtonOptions{
					Label: a.T("btn_cancel"), Small: true, Variant: BtnSecondary,
					OnClick: func() { a.ShowPromptOptSetup.Set(false) },
				})
				PsButton(a, ButtonOptions{
					Label: a.T("prompt_opt_setup_action"), Small: true, Variant: BtnPrimary,
					OnClick: func() {
						if snap.Settings.PromptOptimization.RecommendedCandidate != nil {
							a.OpenSettings(SettingsTabDefaults, FilterAll, "")
						} else {
							a.OpenSettings(SettingsTabProviders, FilterLLM, "")
						}
					},
				})
			})
		})
		return
	}

	latest := snap.UpdateState.LatestVersion
	showUpdate := !a.ShowSettings.Get() && !a.IsOnboardingVisible(snap) && a.Tour.Get() == nil &&
		!snap.EraseState.Active && !snap.EraseState.AdjustingSelection &&
		snap.UpdateState.HasActiveUpdate && latest != "" && a.SnoozedUpdateVersion.Get() != latest
	if showUpdate {
		PsModalBackdrop(a, func() { a.SnoozedUpdateVersion.Set(latest) }, func() {
			ui.Text(a.T("update_popup_title", "version", latest)).Style(s.FontSize(13), s.FontWeight(s.Semibold), s.TextColor(p.Text))
			ui.Text(a.T("update_popup_hint")).Style(s.FontSize(12), s.TextColor(p.TextMuted))
			if notes := strings.TrimSpace(snap.UpdateState.Notes); notes != "" {
				if runes := []rune(notes); len(runes) > 160 {
					notes = string(runes[:160]) + "…"
				}
				ui.Text(notes).Style(s.FontSize(11), s.TextColor(p.TextSubtle))
			}
			ui.Row().Style(s.Width(s.Fill), s.Justify(s.End), s.Gap(6)).Children(func() {
				PsButton(a, ButtonOptions{
					Label: a.T("update_btn_ignore"), Small: true, Variant: BtnQuiet,
					OnClick: func() {
						a.SnoozedUpdateVersion.Set(latest)
						a.RPC("update.ignoreVersion", map[string]any{"version": latest}, nil, nil)
					},
				})
				PsButton(a, ButtonOptions{
					Label: a.T("update_popup_btn_later"), Small: true, Variant: BtnSecondary,
					OnClick: func() { a.SnoozedUpdateVersion.Set(latest) },
				})
				PsButton(a, ButtonOptions{
					Label: a.T("update_popup_btn_download"), Small: true, Variant: BtnPrimary,
					OnClick: func() {
						a.SnoozedUpdateVersion.Set(latest)
						a.RPC("app.openExternal", map[string]any{"url": snap.UpdateState.DownloadURL}, nil, nil)
					},
				})
			})
		})
	}
}
