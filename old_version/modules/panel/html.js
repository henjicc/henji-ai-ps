// modules/panel/html.js
// 主面板 HTML 模板

module.exports = `
<div class="panel-container">

    <!-- ================= Tab 导航区域 ================= -->
    <header class="tab-header">
        <div class="sp-tabs" id="main-tabs">
            <div class="sp-tab selected" data-tab="edit">
                <sp-label data-i18n="tab_edit">编辑</sp-label>
            </div>
            <div class="sp-tab" data-tab="generate">
                <sp-label data-i18n="tab_generate">生成</sp-label>
            </div>
            <div class="sp-tab" data-tab="tools">
                <sp-label data-i18n="tab_tools">工具</sp-label>
            </div>
        </div>
        <sp-action-button id="btn-open-settings" quiet title="设置">
            <div slot="icon" class="icon">
                <svg width="48" height="48" viewBox="0 0 48 48" fill="none" xmlns="http://www.w3.org/2000/svg">
                    <path
                        d="M18.2838 43.1713C14.9327 42.1736 11.9498 40.3213 9.58787 37.867C10.469 36.8227 11 35.4734 11 34.0001C11 30.6864 8.31371 28.0001 5 28.0001C4.79955 28.0001 4.60139 28.01 4.40599 28.0292C4.13979 26.7277 4 25.3803 4 24.0001C4 21.9095 4.32077 19.8938 4.91579 17.9995C4.94381 17.9999 4.97188 18.0001 5 18.0001C8.31371 18.0001 11 15.3138 11 12.0001C11 11.0488 10.7786 10.1493 10.3846 9.35011C12.6975 7.1995 15.5205 5.59002 18.6521 4.72314C19.6444 6.66819 21.6667 8.00013 24 8.00013C26.3333 8.00013 28.3556 6.66819 29.3479 4.72314C32.4795 5.59002 35.3025 7.1995 37.6154 9.35011C37.2214 10.1493 37 11.0488 37 12.0001C37 15.3138 39.6863 18.0001 43 18.0001C43.0281 18.0001 43.0562 17.9999 43.0842 17.9995C43.6792 19.8938 44 21.9095 44 24.0001C44 25.3803 43.8602 26.7277 43.594 28.0292C43.3986 28.01 43.2005 28.0001 43 28.0001C39.6863 28.0001 37 30.6864 37 34.0001C37 35.4734 37.531 36.8227 38.4121 37.867C36.0502 40.3213 33.0673 42.1736 29.7162 43.1713C28.9428 40.752 26.676 39.0001 24 39.0001C21.324 39.0001 19.0572 40.752 18.2838 43.1713Z"
                        fill="none" stroke="#ffffff" stroke-width="4" stroke-linejoin="round" />
                    <path
                        d="M24 31C27.866 31 31 27.866 31 24C31 20.134 27.866 17 24 17C20.134 17 17 20.134 17 24C17 27.866 20.134 31 24 31Z"
                        fill="none" stroke="#ffffff" stroke-width="4" stroke-linejoin="round" />
                </svg>
            </div>
        </sp-action-button>
    </header>

    <section class="task-center" id="task-center" style="display: none;">
        <div class="task-center-summary" id="task-center-summary"></div>
        <div class="task-center-panel" id="task-center-panel">
            <div class="task-center-list" id="task-center-list"></div>
        </div>
    </section>

    <!-- ================= 编辑 Tab 内容 ================= -->
    <div id="tab-content-edit" class="tab-content">
        <!-- 模型选择 -->
        <section class="section">
            <sp-label data-i18n="label_model">模型</sp-label>
            <sp-picker id="model-selector" value="seedream-4.5" style="width: 100%;">
                <sp-menu slot="options">
                    <!-- Options will be populated by JS -->
                </sp-menu>
            </sp-picker>
        </section>

        <!-- 参考图上传 -->
        <section class="section">
            <sp-label data-i18n="label_ref_images">参考图</sp-label>
            <div class="ref-images-container" id="ref-images">
                <div class="add-image-btn" id="btn-add-ref">
                    <svg viewBox="0 0 18 18" width="12" height="12">
                        <path fill="currentColor"
                            d="M15,8H10V3a1,1,0,0,0-2,0V8H3a1,1,0,0,0,0,2H8v5a1,1,0,0,0,2,0V10h5a1,1,0,0,0,0-2Z" />
                    </svg>
                </div>
            </div>
        </section>

        <!-- 提示词 -->
        <section class="section">
            <sp-label data-i18n="label_prompt">提示词</sp-label>
            <div class="textarea-container">
                <div class="textarea-wrapper">
                    <sp-textarea id="prompt" data-i18n-placeholder="placeholder_prompt" placeholder="描述你想生成的图像..." multiline
                        style="width: 100%; height: 80px;"></sp-textarea>
                </div>
                <div class="resize-handler" data-target="prompt"></div>
            </div>

            <!-- 数量滑块 -->
            <div class="param-row" id="quantity-row" style="margin-top: 12px;">
                <sp-label data-i18n="label_quantity">数量</sp-label>
                <div style="display: flex; align-items: center; gap: 8px; flex: 1;">
                    <sp-slider id="quantity-slider" min="1" max="6" value="1" step="1" style="flex: 1;"></sp-slider>
                    <sp-label id="quantity-value" style="min-width: 20px; text-align: right;">1</sp-label>
                </div>
            </div>

            <!-- KIE 分辨率选择 (默认隐藏，用于 Nano Banana Pro, Seedream 4.0/4.5) -->
            <div class="param-row kie-only" id="resolution-row"
                style="margin-top: 12px; display: none; flex-direction: column;">
                <sp-label data-i18n="label_resolution" style="margin-bottom: 4px;">分辨率</sp-label>
                <div style="display: flex;">
                    <sp-action-button id="btn-res-1k" size="s"
                        style="width: 80px; height: 32px; margin-right: 8px;">1K</sp-action-button>
                    <sp-action-button id="btn-res-2k" size="s" class="selected"
                        style="width: 80px; height: 32px; margin-right: 8px;">2K</sp-action-button>
                    <sp-action-button id="btn-res-4k" size="s"
                        style="width: 80px; height: 32px;">4K</sp-action-button>
                </div>
            </div>

            <!-- Grsai Model 选择器 (默认隐藏) -->
            <div class="param-row grsai-only" id="grsai-model-row"
                style="margin-top: 12px; display: none; flex-direction: column;">
                <sp-label data-i18n="label_grsai_version" style="margin-bottom: 4px;">版本</sp-label>
                <sp-picker id="grsai-model-selector" style="width: 100%;">
                    <sp-menu slot="options">
                        <sp-menu-item value="nano-banana-pro" selected>Nano Banana Pro</sp-menu-item>
                        <sp-menu-item value="nano-banana-pro-vt">Nano Banana Pro VT</sp-menu-item>
                        <sp-menu-item value="nano-banana-pro-cl">Nano Banana Pro CL</sp-menu-item>
                        <sp-menu-item value="nano-banana-pro-vip">Nano Banana Pro VIP</sp-menu-item>
                        <sp-menu-item value="nano-banana-pro-4k-vip">Nano Banana Pro 4K VIP</sp-menu-item>
                        <sp-menu-item value="nano-banana-fast">Nano Banana Fast</sp-menu-item>
                        <sp-menu-item value="nano-banana">Nano Banana</sp-menu-item>
                    </sp-menu>
                </sp-picker>
            </div>

            <!-- Grsai 分辨率选择 (默认隐藏) -->
            <div class="param-row grsai-only" id="grsai-resolution-row"
                style="margin-top: 8px; display: none; flex-direction: column;">
                <sp-label data-i18n="label_resolution" style="margin-bottom: 4px;">分辨率</sp-label>
                <div style="display: flex;">
                    <sp-action-button id="btn-grsai-res-1k" size="s"
                        style="width: 60px; height: 32px; margin-right: 8px;">1K</sp-action-button>
                    <sp-action-button id="btn-grsai-res-2k" size="s" class="selected"
                        style="width: 60px; height: 32px; margin-right: 8px;">2K</sp-action-button>
                    <sp-action-button id="btn-grsai-res-4k" size="s"
                        style="width: 60px; height: 32px;">4K</sp-action-button>
                </div>
            </div>

            <!-- Grsai GPT 版本选择器 (默认隐藏) -->
            <div class="param-row grsai-gpt-only" id="grsai-gpt-version-row"
                style="margin-top: 12px; display: none; flex-direction: column;">
                <sp-label data-i18n="label_grsai_version" style="margin-bottom: 4px;">版本</sp-label>
                <sp-picker id="grsai-gpt-version-selector" style="width: 100%;">
                    <sp-menu slot="options">
                        <sp-menu-item value="gpt-image-1.5" selected>GPT Image 1.5</sp-menu-item>
                        <sp-menu-item value="sora-image">Sora Image</sp-menu-item>
                    </sp-menu>
                </sp-picker>
            </div>
        </section>

        <!-- 高级参数（可折叠） -->
        <div class="section advanced collapsible-section open" id="advanced-section">
            <div class="collapsible-header" id="btn-toggle-advanced">
                <span data-i18n="label_advanced"
                    style="font-size: 11px; font-weight: 700; color: var(--uxp-host-text-color);">高级参数</span>
                <span class="arrow">◀</span>
            </div>

            <div class="collapsible-content" id="advanced-content">
                <!-- Quality Setting -->
                <div class="param-row" style="margin-top: 8px; display: flex; flex-direction: column;">
                    <sp-label data-i18n="label_auto_size" style="margin-bottom: 4px;">自动调整尺寸</sp-label>
                    <div style="display: flex;">
                        <sp-action-button id="btn-size-2k" size="s"
                            style="width: 64px; height: 32px; margin-right: 8px;">2K</sp-action-button>
                        <sp-action-button id="btn-size-4k" size="s"
                            style="width: 64px; height: 32px;">4K</sp-action-button>
                    </div>
                </div>

                <div class="param-row" style="margin-top: 8px; display: flex; flex-direction: column;">
                    <sp-label data-i18n="label_optimize_prompt" style="margin-bottom: 4px;">提示词优化</sp-label>
                    <sp-picker id="optimize-prompt" style="width: 100%;">
                        <sp-menu slot="options">
                            <sp-menu-item value="disabled" selected data-i18n="option_disabled">禁用</sp-menu-item>
                            <sp-menu-item value="standard" data-i18n="option_standard">标准</sp-menu-item>
                        </sp-menu>
                    </sp-picker>
                </div>

                <div class="param-row" id="quality-select-row" style="margin-top: 8px; display: none; flex-direction: column;">
                    <sp-label data-i18n="label_quality" style="margin-bottom: 4px;">质量</sp-label>
                    <sp-picker id="quality-select" style="width: 100%;">
                        <sp-menu slot="options">
                            <sp-menu-item value="auto" selected data-i18n="option_quality_auto">自动</sp-menu-item>
                            <sp-menu-item value="low" data-i18n="option_quality_low">低</sp-menu-item>
                            <sp-menu-item value="medium" data-i18n="option_quality_medium">标准</sp-menu-item>
                            <sp-menu-item value="high" data-i18n="option_quality_high">高质量</sp-menu-item>
                        </sp-menu>
                    </sp-picker>
                </div>

                <div class="param-row" id="google-search-row" style="margin-top: 8px; display: none; flex-direction: column;">
                    <sp-label data-i18n="label_google_search" style="margin-bottom: 4px;">Google 搜索</sp-label>
                    <div style="display: flex;">
                        <sp-action-button id="btn-google-search-toggle" size="s"
                            style="width: 80px; height: 32px;" data-i18n="option_disabled">禁用</sp-action-button>
                    </div>
                </div>

                <div class="param-row" style="margin-top: 8px;">
                    <sp-label data-i18n="label_create_result_mask">创建结果蒙版</sp-label>
                    <sp-checkbox id="create-result-mask" checked></sp-checkbox>
                </div>

                <div class="param-row" style="margin-top: 8px;">
                    <sp-label data-i18n="label_create_hidden_mask">创建隐藏蒙版</sp-label>
                    <sp-checkbox id="create-hidden-mask"></sp-checkbox>
                </div>

                <div class="param-row" id="mask-feather-row" style="margin-top: 8px;">
                    <sp-label data-i18n="label_feather">蒙版羽化</sp-label>
                    <div style="display: flex; align-items: center;">
                        <sp-textfield type="number" id="feather-value" value="25" min="0"
                            style="width: 70px;"></sp-textfield>
                        <span style="margin-left: 6px;">px</span>
                    </div>
                </div>

                <!-- 魔搭专有控件 (默认隐藏) -->
                <div class="param-row modelscope-only" id="negative-prompt-row"
                    style="margin-top: 12px; display: none; flex-direction: column;">
                    <sp-label data-i18n="label_negative_prompt" style="margin-bottom: 4px;">负面提示词</sp-label>
                    <div class="textarea-container">
                        <div class="textarea-wrapper">
                            <sp-textarea id="negative-prompt" style="width: 100%; height: 50px;">lowres, bad anatomy, bad
                                hands, text, error, missing fingers, extra digit, fewer digits, cropped, worst quality, low
                                quality, normal quality, jpeg artifacts, signature, watermark, username,
                                blurry</sp-textarea>
                        </div>
                        <div class="resize-handler" data-target="negative-prompt"></div>
                    </div>
                </div>

                <div class="param-row modelscope-only" id="steps-row"
                    style="margin-top: 8px; display: none; justify-content: space-between; align-items: center;">
                    <sp-label data-i18n="label_steps">采样步数</sp-label>
                    <sp-textfield type="number" id="steps-value" value="9" min="1" max="100"
                        style="width: 80px;"></sp-textfield>
                </div>

                <div class="param-row modelscope-only" id="guidance-row"
                    style="margin-top: 8px; display: none; justify-content: space-between; align-items: center;">
                    <sp-label data-i18n="label_guidance">引导系数</sp-label>
                    <sp-textfield type="number" id="guidance-value" value="1.5" min="1.5" max="20" step="0.1"
                        style="width: 80px;"></sp-textfield>
                </div>

                <div class="param-row modelscope-only" id="max-size-row"
                    style="margin-top: 8px; display: none; justify-content: space-between; align-items: center;">
                    <sp-label data-i18n="label_max_size">尺寸最大值</sp-label>
                    <sp-textfield type="number" id="max-size-value" value="2048" min="64" max="4096"
                        style="width: 80px;"></sp-textfield>
                </div>
            </div>
        </div>

        <div class="spacer"></div>

        <!-- 生成/取消按钮 -->
        <section class="section">
            <!-- 普通状态：生成图像按钮 -->
            <sp-button variant="cta" id="btn-generate" style="width: 100%;" data-i18n="btn_generate">
                生成图像
            </sp-button>
            <!-- 生成中状态：悬停切换容器 -->
            <div id="generating-btn-wrapper" class="generating-btn-wrapper" style="display: none;">
                <sp-action-button id="btn-generating" class="generating-btn" style="width: 100%;" data-i18n="btn_generating">
                    生成中...
                </sp-action-button>
                <sp-action-button id="btn-cancel-generate" class="cancel-btn" style="width: 100%;" data-i18n="btn_cancel_generate">
                    取消生成
                </sp-action-button>
            </div>
        </section>

        <!-- 结果展示 -->
        <section class="section results" id="results-section" style="display: none;">
            <sp-label id="results-title" data-i18n="label_results">生成结果</sp-label>
            <div class="result-gallery" id="result-gallery"></div>
        </section>
    </div>

    <!-- ================= 生成 Tab 内容 ================= -->
    <div id="tab-content-generate" class="tab-content hidden">
        <!-- 模型选择 -->
        <section class="section">
            <sp-label data-i18n="label_model">模型</sp-label>
            <sp-picker id="gen-model-selector" value="seedream-4.0" style="width: 100%;">
                <sp-menu slot="options">
                    <!-- Options will be populated by JS -->
                </sp-menu>
            </sp-picker>
        </section>

        <!-- 参考图上传 -->
        <section class="section" id="gen-ref-section">
            <sp-label data-i18n="label_ref_images">参考图</sp-label>
            <div class="ref-images-container" id="gen-ref-images">
                <div class="add-image-btn" id="gen-btn-add-ref">
                    <svg viewBox="0 0 18 18" width="12" height="12">
                        <path fill="currentColor"
                            d="M15,8H10V3a1,1,0,0,0-2,0V8H3a1,1,0,0,0,0,2H8v5a1,1,0,0,0,2,0V10h5a1,1,0,0,0,0-2Z" />
                    </svg>
                </div>
            </div>
        </section>

        <!-- 比例选择 -->
        <section class="section" id="gen-ratio-section">
            <sp-label data-i18n="label_ratio">比例</sp-label>
            <div class="ratio-buttons" id="gen-ratio-buttons">
                <sp-action-button id="gen-ratio-follow" size="s" class="ratio-btn selected" data-i18n="btn_follow_selection">跟随选区</sp-action-button>
                <!-- 其他比例按钮由 JS 动态生成 -->
            </div>
        </section>

        <!-- 提示词 -->
        <section class="section">
            <sp-label data-i18n="label_prompt">提示词</sp-label>
            <div class="textarea-container">
                <div class="textarea-wrapper">
                    <sp-textarea id="gen-prompt" data-i18n-placeholder="placeholder_prompt" placeholder="描述你想生成的图像..."
                        multiline style="width: 100%; height: 80px;"></sp-textarea>
                </div>
                <div class="resize-handler" data-target="gen-prompt"></div>
            </div>

            <!-- 数量滑块 -->
            <div class="param-row" id="gen-quantity-row" style="margin-top: 12px;">
                <sp-label data-i18n="label_quantity">数量</sp-label>
                <div style="display: flex; align-items: center; gap: 8px; flex: 1;">
                    <sp-slider id="gen-quantity-slider" min="1" max="6" value="1" step="1"
                        style="flex: 1;"></sp-slider>
                    <sp-label id="gen-quantity-value" style="min-width: 20px; text-align: right;">1</sp-label>
                </div>
            </div>

            <!-- KIE 分辨率选择 (默认隐藏，用于 Nano Banana Pro, Seedream 4.0/4.5) -->
            <div class="param-row kie-only" id="gen-resolution-row"
                style="margin-top: 12px; display: none; flex-direction: column;">
                <sp-label data-i18n="label_resolution" style="margin-bottom: 4px;">分辨率</sp-label>
                <div style="display: flex;">
                    <sp-action-button id="gen-btn-res-1k" size="s"
                        style="width: 80px; height: 32px; margin-right: 8px;">1K</sp-action-button>
                    <sp-action-button id="gen-btn-res-2k" size="s" class="selected"
                        style="width: 80px; height: 32px; margin-right: 8px;">2K</sp-action-button>
                    <sp-action-button id="gen-btn-res-4k" size="s"
                        style="width: 80px; height: 32px;">4K</sp-action-button>
                </div>
            </div>

            <!-- Grsai Model 选择器 (默认隐藏) -->
            <div class="param-row grsai-only" id="gen-grsai-model-row"
                style="margin-top: 12px; display: none; flex-direction: column;">
                <sp-label data-i18n="label_grsai_version" style="margin-bottom: 4px;">版本</sp-label>
                <sp-picker id="gen-grsai-model-selector" style="width: 100%;">
                    <sp-menu slot="options">
                        <sp-menu-item value="nano-banana-pro" selected>Nano Banana Pro</sp-menu-item>
                        <sp-menu-item value="nano-banana-pro-vt">Nano Banana Pro VT</sp-menu-item>
                        <sp-menu-item value="nano-banana-pro-cl">Nano Banana Pro CL</sp-menu-item>
                        <sp-menu-item value="nano-banana-pro-vip">Nano Banana Pro VIP</sp-menu-item>
                        <sp-menu-item value="nano-banana-pro-4k-vip">Nano Banana Pro 4K VIP</sp-menu-item>
                        <sp-menu-item value="nano-banana-fast">Nano Banana Fast</sp-menu-item>
                        <sp-menu-item value="nano-banana">Nano Banana</sp-menu-item>
                    </sp-menu>
                </sp-picker>
            </div>

            <!-- Grsai 分辨率选择 (默认隐藏) -->
            <div class="param-row grsai-only" id="gen-grsai-resolution-row"
                style="margin-top: 8px; display: none; flex-direction: column;">
                <sp-label data-i18n="label_resolution" style="margin-bottom: 4px;">分辨率</sp-label>
                <div style="display: flex;">
                    <sp-action-button id="gen-btn-grsai-res-1k" size="s"
                        style="width: 60px; height: 32px; margin-right: 8px;">1K</sp-action-button>
                    <sp-action-button id="gen-btn-grsai-res-2k" size="s" class="selected"
                        style="width: 60px; height: 32px; margin-right: 8px;">2K</sp-action-button>
                    <sp-action-button id="gen-btn-grsai-res-4k" size="s"
                        style="width: 60px; height: 32px;">4K</sp-action-button>
                </div>
            </div>

            <!-- Grsai GPT 版本选择器 (默认隐藏) -->
            <div class="param-row grsai-gpt-only" id="gen-grsai-gpt-version-row"
                style="margin-top: 12px; display: none; flex-direction: column;">
                <sp-label data-i18n="label_grsai_version" style="margin-bottom: 4px;">版本</sp-label>
                <sp-picker id="gen-grsai-gpt-version-selector" style="width: 100%;">
                    <sp-menu slot="options">
                        <sp-menu-item value="gpt-image-1.5" selected>GPT Image 1.5</sp-menu-item>
                        <sp-menu-item value="sora-image">Sora Image</sp-menu-item>
                    </sp-menu>
                </sp-picker>
            </div>
        </section>

        <!-- 高级参数（可折叠） -->
        <div class="section advanced collapsible-section open" id="gen-advanced-section">
            <div class="collapsible-header" id="gen-btn-toggle-advanced">
                <span data-i18n="label_advanced"
                    style="font-size: 11px; font-weight: 700; color: var(--uxp-host-text-color);">高级参数</span>
                <span class="arrow">◀</span>
            </div>

            <div class="collapsible-content" id="gen-advanced-content">
                <!-- 自动调整尺寸 -->
                <div class="param-row" style="margin-top: 8px; display: flex; flex-direction: column;">
                    <sp-label data-i18n="label_auto_size" style="margin-bottom: 4px;">自动调整尺寸</sp-label>
                    <div style="display: flex;">
                        <sp-action-button id="gen-btn-size-2k" size="s"
                            style="width: 64px; height: 32px; margin-right: 8px;">2K</sp-action-button>
                        <sp-action-button id="gen-btn-size-4k" size="s"
                            style="width: 64px; height: 32px;">4K</sp-action-button>
                    </div>
                </div>

                <!-- 提示词优化 -->
                <div class="param-row" style="margin-top: 8px; display: flex; flex-direction: column;">
                    <sp-label data-i18n="label_optimize_prompt" style="margin-bottom: 4px;">提示词优化</sp-label>
                    <sp-picker id="gen-optimize-prompt" style="width: 100%;">
                        <sp-menu slot="options">
                            <sp-menu-item value="disabled" selected data-i18n="option_disabled">禁用</sp-menu-item>
                            <sp-menu-item value="standard" data-i18n="option_standard">标准</sp-menu-item>
                        </sp-menu>
                    </sp-picker>
                </div>

                <div class="param-row" id="gen-quality-select-row" style="margin-top: 8px; display: none; flex-direction: column;">
                    <sp-label data-i18n="label_quality" style="margin-bottom: 4px;">质量</sp-label>
                    <sp-picker id="gen-quality-select" style="width: 100%;">
                        <sp-menu slot="options">
                            <sp-menu-item value="auto" selected data-i18n="option_quality_auto">自动</sp-menu-item>
                            <sp-menu-item value="low" data-i18n="option_quality_low">低</sp-menu-item>
                            <sp-menu-item value="medium" data-i18n="option_quality_medium">标准</sp-menu-item>
                            <sp-menu-item value="high" data-i18n="option_quality_high">高质量</sp-menu-item>
                        </sp-menu>
                    </sp-picker>
                </div>

                <div class="param-row" id="gen-google-search-row" style="margin-top: 8px; display: none; flex-direction: column;">
                    <sp-label data-i18n="label_google_search" style="margin-bottom: 4px;">Google 搜索</sp-label>
                    <div style="display: flex;">
                        <sp-action-button id="gen-btn-google-search-toggle" size="s"
                            style="width: 80px; height: 32px;" data-i18n="option_disabled">禁用</sp-action-button>
                    </div>
                </div>
                <!-- 注意：生成 Tab 不包含羽化选项 -->

                <!-- 魔搭专有控件 (默认隐藏) -->
                <div class="param-row modelscope-only" id="gen-negative-prompt-row"
                    style="margin-top: 12px; display: none; flex-direction: column;">
                    <sp-label data-i18n="label_negative_prompt" style="margin-bottom: 4px;">负面提示词</sp-label>
                    <div class="textarea-container">
                        <div class="textarea-wrapper">
                            <sp-textarea id="gen-negative-prompt" style="width: 100%; height: 50px;">lowres, bad anatomy,
                                bad hands, text, error, missing fingers, extra digit, fewer digits, cropped, worst quality,
                                low quality, normal quality, jpeg artifacts, signature, watermark, username,
                                blurry</sp-textarea>
                        </div>
                        <div class="resize-handler" data-target="gen-negative-prompt"></div>
                    </div>
                </div>

                <div class="param-row modelscope-only" id="gen-steps-row"
                    style="margin-top: 8px; display: none; justify-content: space-between; align-items: center;">
                    <sp-label data-i18n="label_steps">采样步数</sp-label>
                    <sp-textfield type="number" id="gen-steps-value" value="9" min="1" max="100"
                        style="width: 80px;"></sp-textfield>
                </div>

                <div class="param-row modelscope-only" id="gen-guidance-row"
                    style="margin-top: 8px; display: none; justify-content: space-between; align-items: center;">
                    <sp-label data-i18n="label_guidance">引导系数</sp-label>
                    <sp-textfield type="number" id="gen-guidance-value" value="1.5" min="1.5" max="20" step="0.1"
                        style="width: 80px;"></sp-textfield>
                </div>

                <div class="param-row modelscope-only" id="gen-max-size-row"
                    style="margin-top: 8px; display: none; justify-content: space-between; align-items: center;">
                    <sp-label data-i18n="label_max_size">尺寸最大值</sp-label>
                    <sp-textfield type="number" id="gen-max-size-value" value="2048" min="64" max="4096"
                        style="width: 80px;"></sp-textfield>
                </div>
            </div>
        </div>

        <div class="spacer"></div>

        <!-- 生成/取消按钮 -->
        <section class="section">
            <!-- 普通状态：生成图像按钮 -->
            <sp-button variant="cta" id="gen-btn-generate" style="width: 100%;" data-i18n="btn_generate">
                生成图像
            </sp-button>
            <!-- 生成中状态：悬停切换容器 -->
            <div id="gen-generating-btn-wrapper" class="generating-btn-wrapper" style="display: none;">
                <sp-action-button id="gen-btn-generating" class="generating-btn" style="width: 100%;" data-i18n="btn_generating">
                    生成中...
                </sp-action-button>
                <sp-action-button id="gen-btn-cancel-generate" class="cancel-btn" style="width: 100%;" data-i18n="btn_cancel_generate">
                    取消生成
                </sp-action-button>
            </div>
        </section>

        <!-- 结果展示 -->
        <section class="section results" id="gen-results-section" style="display: none;">
            <sp-label id="gen-results-title" data-i18n="label_results">生成结果</sp-label>
            <div class="result-gallery" id="gen-result-gallery"></div>
        </section>
    </div>

    <!-- ================= 工具 Tab 内容 ================= -->
    <div id="tab-content-tools" class="tab-content hidden">
        <!-- 工具选择 -->
        <section class="section">
            <sp-label data-i18n="label_tool_select">选择工具</sp-label>
            <sp-picker id="tool-selector" style="width: 100%;">
                <sp-menu slot="options">
                    <!-- Options populated by JS -->
                </sp-menu>
            </sp-picker>
            <sp-body size="S" id="tool-description" style="margin-top: 8px; color: var(--uxp-host-text-color-secondary);">
                <!-- 工具描述 -->
            </sp-body>
        </section>

        <!-- 动态参数区域 -->
        <section class="section" id="tool-params-container" style="display: none;">
            <div id="tool-params-dynamic"></div>
        </section>

        <div class="spacer"></div>

        <!-- 运行按钮 -->
        <section class="section">
            <sp-button variant="cta" id="btn-run-tool" style="width: 100%;">
                运行工具
            </sp-button>
        </section>
    </div>

    <!-- ================= 设置视图 ================= -->
    <div id="view-settings" class="view" style="display: none;">
        <header class="header" style="display: flex; justify-content: space-between; align-items: center;">
            <sp-heading size="S" data-i18n="title_settings">设置</sp-heading>
            <sp-action-button id="btn-close-settings" quiet>
                <div slot="icon" class="icon">
                    <svg viewBox="0 0 18 18">
                        <path
                            d="M14.53 4.53l-1.06-1.06L9 7.94 4.53 3.47 3.47 4.53 7.94 9l-4.47 4.47 1.06 1.06L9 10.06l4.47 4.47 1.06-1.06L10.06 9z">
                        </path>
                    </svg>
                </div>
            </sp-action-button>
        </header>


        <div class="view-content">
            <!-- API 密钥管理 -->
            <!-- 语言设置 -->
            <div class="settings-section">
                <sp-label size="L" data-i18n="label_language">语言/Language</sp-label>
                <sp-picker id="language-selector" style="width: 100%;">
                    <sp-menu slot="options">
                        <sp-menu-item value="zh" selected>中文</sp-menu-item>
                        <sp-menu-item value="en">English</sp-menu-item>
                    </sp-menu>
                </sp-picker>
            </div>


            <!-- 图层颜色设置 -->
            <div class="settings-section" style="margin-top: 12px;">
                <sp-label size="L" data-i18n="label_layer_color">图层颜色</sp-label>
                <div id="layer-color-swatches"
                    style="display: flex; margin-top: 8px; flex-wrap: wrap; padding-left: 4px;">
                    <div class="color-swatch selected" data-color="none" title="无"
                        style="width: 22px; height: 22px; border-radius: 4px; background: linear-gradient(135deg, #555 45%, #888 55%); position: relative; cursor: pointer; margin-right: 6px; margin-bottom: 6px;">
                        <svg viewBox="0 0 22 22"
                            style="position: absolute; top: 0; left: 0; width: 100%; height: 100%;">
                            <line x1="4" y1="4" x2="18" y2="18" stroke="#ff4444" stroke-width="2" />
                        </svg>
                    </div>
                    <div class="color-swatch" data-color="red" title="红色"
                        style="width: 22px; height: 22px; border-radius: 4px; background: #FF756E; cursor: pointer; margin-right: 6px; margin-bottom: 6px;">
                    </div>
                    <div class="color-swatch" data-color="orange" title="橙色"
                        style="width: 22px; height: 22px; border-radius: 4px; background: #FAA855; cursor: pointer; margin-right: 6px; margin-bottom: 6px;">
                    </div>
                    <div class="color-swatch" data-color="yellowColor" title="黄色"
                        style="width: 22px; height: 22px; border-radius: 4px; background: #E3DB5D; cursor: pointer; margin-right: 6px; margin-bottom: 6px;">
                    </div>
                    <div class="color-swatch" data-color="grain" title="绿色"
                        style="width: 22px; height: 22px; border-radius: 4px; background: #94DF7D; cursor: pointer; margin-right: 6px; margin-bottom: 6px;">
                    </div>
                    <div class="color-swatch" data-color="seafoam" title="海蓝色"
                        style="width: 22px; height: 22px; border-radius: 4px; background: #1B959A; cursor: pointer; margin-right: 6px; margin-bottom: 6px;">
                    </div>
                    <div class="color-swatch" data-color="blue" title="蓝色"
                        style="width: 22px; height: 22px; border-radius: 4px; background: #89BDF8; cursor: pointer; margin-right: 6px; margin-bottom: 6px;">
                    </div>
                    <div class="color-swatch" data-color="indigo" title="靛蓝色"
                        style="width: 22px; height: 22px; border-radius: 4px; background: #6767EC; cursor: pointer; margin-right: 6px; margin-bottom: 6px;">
                    </div>
                    <div class="color-swatch" data-color="magenta" title="洋红"
                        style="width: 22px; height: 22px; border-radius: 4px; background: #D83790; cursor: pointer; margin-right: 6px; margin-bottom: 6px;">
                    </div>
                    <div class="color-swatch" data-color="fuchsia" title="紫红色"
                        style="width: 22px; height: 22px; border-radius: 4px; background: #C038CC; cursor: pointer; margin-right: 6px; margin-bottom: 6px;">
                    </div>
                    <div class="color-swatch" data-color="violet" title="紫罗兰色"
                        style="width: 22px; height: 22px; border-radius: 4px; background: #A38DDD; cursor: pointer; margin-right: 6px; margin-bottom: 6px;">
                    </div>
                    <div class="color-swatch" data-color="gray" title="灰色"
                        style="width: 22px; height: 22px; border-radius: 4px; background: #ACACAC; cursor: pointer; margin-right: 6px; margin-bottom: 6px;">
                    </div>
                </div>
            </div>

            <sp-divider size="medium" style="margin: 16px 0;"></sp-divider>

            <div class="settings-section">
                <sp-label size="L" data-i18n="label_api_keys">API 密钥</sp-label>
                <div class="api-key-row">
                    <div style="display: flex; align-items: center; gap: 6px; margin-bottom: 4px;">
                        <sp-body data-i18n="label_ppio">派欧云 (PPIO)</sp-body>
                        <sp-action-button id="link-ppio" quiet size="xs" title="打开 PPIO 网站">
                            <div slot="icon" style="width: 14px; height: 14px;">
                                <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor">
                                    <path d="M19 19H5V5h7V3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14c1.1 0 2-.9 2-2v-7h-2v7zM14 3v2h3.59l-9.83 9.83 1.41 1.41L19 6.41V10h2V3h-7z"/>
                                </svg>
                            </div>
                        </sp-action-button>
                    </div>
                    <sp-textfield type="password" id="api-key-ppio" data-i18n-placeholder="placeholder_api_key"
                        placeholder="请输入 API Key" style="width: 100%;"></sp-textfield>
                </div>
                <div class="api-key-row" style="margin-top: 12px;">
                    <div style="display: flex; align-items: center; gap: 6px; margin-bottom: 4px;">
                        <sp-body data-i18n="label_modelscope">魔搭 (ModelScope)</sp-body>
                        <sp-action-button id="link-modelscope" quiet size="xs" title="打开 ModelScope 网站">
                            <div slot="icon" style="width: 14px; height: 14px;">
                                <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor">
                                    <path d="M19 19H5V5h7V3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14c1.1 0 2-.9 2-2v-7h-2v7zM14 3v2h3.59l-9.83 9.83 1.41 1.41L19 6.41V10h2V3h-7z"/>
                                </svg>
                            </div>
                        </sp-action-button>
                    </div>
                    <sp-textfield type="password" id="api-key-modelscope"
                        data-i18n-placeholder="placeholder_api_key" placeholder="请输入 SDK Token"
                        style="width: 100%;"></sp-textfield>
                </div>
                <div class="api-key-row" style="margin-top: 12px;">
                    <div style="display: flex; align-items: center; gap: 6px; margin-bottom: 4px;">
                        <sp-body data-i18n="label_kie">KIE</sp-body>
                        <sp-action-button id="link-kie" quiet size="xs" title="打开 KIE 网站">
                            <div slot="icon" style="width: 14px; height: 14px;">
                                <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor">
                                    <path d="M19 19H5V5h7V3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14c1.1 0 2-.9 2-2v-7h-2v7zM14 3v2h3.59l-9.83 9.83 1.41 1.41L19 6.41V10h2V3h-7z"/>
                                </svg>
                            </div>
                        </sp-action-button>
                    </div>
                    <sp-textfield type="password" id="api-key-kie"
                        data-i18n-placeholder="placeholder_api_key" placeholder="请输入 API Key"
                        style="width: 100%;"></sp-textfield>
                </div>
                <div class="api-key-row" style="margin-top: 12px;">
                    <div style="display: flex; align-items: center; gap: 6px; margin-bottom: 4px;">
                        <sp-body data-i18n="label_grsai">Grsai</sp-body>
                        <sp-action-button id="link-grsai" quiet size="xs" title="打开 Grsai 网站">
                            <div slot="icon" style="width: 14px; height: 14px;">
                                <svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor">
                                    <path d="M19 19H5V5h7V3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14c1.1 0 2-.9 2-2v-7h-2v7zM14 3v2h3.59l-9.83 9.83 1.41 1.41L19 6.41V10h2V3h-7z"/>
                                </svg>
                            </div>
                        </sp-action-button>
                    </div>
                    <sp-textfield type="password" id="api-key-grsai"
                        data-i18n-placeholder="placeholder_api_key" placeholder="请输入 API Key"
                        style="width: 100%;"></sp-textfield>
                </div>
            </div>

            <sp-divider size="medium" style="margin: 16px 0;"></sp-divider>

            <!-- 比例预设管理 -->
            <div class="settings-section">
                <sp-label size="L" data-i18n="label_ratio_presets">比例预设</sp-label>
                <div style="margin-bottom: 8px;">
                    <sp-checkbox id="adjust-ratio" checked data-i18n="checkbox_adjust_ratio">调整选区比例</sp-checkbox>
                </div>
                <sp-body size="S" style="color: #888; margin-bottom: 8px;"
                    data-i18n="info_ratio_lock">关闭后可自由输入任意尺寸</sp-body>

                <div class="ratio-list" id="ratio-list">
                    <!-- JavaScript 动态生成 -->
                </div>

                <div class="add-ratio-row">
                    <sp-textfield id="new-ratio" data-i18n-placeholder="placeholder_new_ratio" placeholder="如 16:9"
                        style="width: 80px;"></sp-textfield>
                    <sp-button variant="secondary" id="btn-add-ratio" data-i18n="btn_add">添加</sp-button>
                    <sp-button variant="secondary" id="btn-reset-ratios" data-i18n="btn_reset">重置</sp-button>
                </div>
            </div>
        </div>


    </div>

</div>
`;
