// modules/model_settings/html.js
// 模型管理面板 HTML 模板

module.exports = `
<div class="model-manager-container" style="padding: 12px; display: flex; flex-direction: column; height: 100%; overflow-y: auto;">
    <header style="margin-bottom: 16px; flex-shrink: 0;">
        <sp-heading size="S" data-i18n="title_model_manager">模型管理</sp-heading>
    </header>

    <!-- 模型可见性设置 -->
    <section style="margin-bottom: 16px; flex-shrink: 0;">
        <sp-label size="M" data-i18n="label_model_visibility" style="margin-bottom: 8px; display: block;">模型可见性</sp-label>
        <sp-body size="XS" style="color: #888; margin-bottom: 12px;" data-i18n="info_model_visibility">
            关闭的模型将不会在主面板的模型选择器中显示
        </sp-body>
        <div id="mm-model-list" class="model-list" style="display: flex; flex-direction: column; gap: 8px;">
            <!-- JS 动态生成 -->
        </div>
    </section>

    <sp-divider size="medium" style="margin: 12px 0; flex-shrink: 0;"></sp-divider>

    <!-- 默认模型设置 -->
    <section style="flex-shrink: 0;">
        <sp-label size="M" data-i18n="label_default_models" style="margin-bottom: 12px; display: block;">默认模型</sp-label>
        
        <div style="margin-bottom: 12px;">
            <sp-label data-i18n="label_default_edit_model" style="margin-bottom: 4px; display: block;">编辑 Tab</sp-label>
            <sp-picker id="mm-default-edit" style="width: 100%;">
                <sp-menu slot="options">
                    <!-- JS 动态生成 -->
                </sp-menu>
            </sp-picker>
        </div>
        
        <div>
            <sp-label data-i18n="label_default_gen_model" style="margin-bottom: 4px; display: block;">生成 Tab</sp-label>
            <sp-picker id="mm-default-gen" style="width: 100%;">
                <sp-menu slot="options">
                    <!-- JS 动态生成 -->
                </sp-menu>
            </sp-picker>
        </div>
    </section>
</div>
`;
