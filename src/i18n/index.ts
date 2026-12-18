import { uxp } from "../globals";

export type LangCode = "zh" | "en";

export const translations: Record<LangCode, Record<string, string>> = {
  zh: {
    task_hint_credentials: "请检查该渠道的 API Key 和访问权限。",
    task_hint_rate_limit: "渠道暂时限流，请稍后再试；已有任务可继续查询。",
    task_hint_network: "请检查网络连接；已有任务优先继续查询，避免重复生成。",
    task_hint_provider: "请根据上方错误检查参数或供应商任务状态。",
    task_stage_capture: "准备输入",
    task_stage_generate: "上传 / 生成中",
    task_stage_poll: "查询远端结果",
    task_elapsed: "已用时 {seconds} 秒",
    task_copy_parameters: "复制生成参数",
    task_save_result: "另存图片",
    history_cache_usage: "结果缓存上限 · 当前约 {size} MB",
    history_cache_limit_hint:
      "达到上限后暂停新增图片缓存，已有结果不会被自动删除。可提高上限或清理任务；重要结果请另存。",
    task_load_results: "加载历史结果",
    task_import_layers: "导入整组图层",
    task_interrupted_query:
      "上次运行已中断，可继续查询已有任务，不会重新生成。",
    task_interrupted_unknown:
      "上次运行已中断，远端状态未知。请先到供应商平台核对，避免重复生成。",
    task_resume_query: "继续查询结果",
    task_bind_current: "关联到当前文档",
    history_issue_save: "历史记录尚未保存成功。请保留面板，稍后重试。",
    history_issue_restore: "历史记录暂时无法读取，原缓存已保留。请重试恢复。",
    history_issue_partial: "部分历史记录或图片缓存不可用，已保留可恢复的结果。",
    history_retry: "重试历史记录",
    panel_error_title: "面板遇到错误",
    panel_error_hint:
      "可以尝试恢复此面板。若再次出错，请复制下方诊断信息反馈。",
    panel_error_retry: "恢复面板",
    tool_upscale: "AI 放大",
    upscale_destination: "结果放置方式",
    upscale_new_document: "新文档（保留放大尺寸）",
    upscale_fit_original: "贴合原图大小",
    upscale_param_upscaleFactor: "放大倍率",
    upscale_param_noiseScale: "噪声强度",
    upscale_param_upscaleMode: "放大模式",
    upscale_param_upscalePrecisionModel: "精确模型",
    upscale_param_upscaleCreativeModel: "创意模型",
    upscale_param_upscaleGenerativeModel: "生成模型",
    upscale_param_faceEnhancement: "人脸增强",
    upscale_param_upscaleCreativity: "创意强度",
    upscale_param_colorPreservation: "保留颜色",
    upscale_param_enhancementStrength: "增强强度",
    upscale_param_preserveAlpha: "保留透明通道",
    upscale_param_upscaleResemblance: "相似度",
    upscale_param_upscaleDetail: "细节",
    upscale_param_falBriaExactFactor: "放大倍率",
    upscale_param_falBriaExactSharpness: "锐度",
    upscale_param_falKandinskyImgSrFactor: "放大倍率",
    upscale_param_falKandinskyImgSrCreativity: "创意强度",
    upscale_option_precision: "精确",
    upscale_option_creative: "创意",
    upscale_option_generative: "生成",
    upscale_option_low: "低",
    upscale_option_medium: "中",
    upscale_option_high: "高",
    upscale_capture: "正在读取文档…",
    upscale_generate: "正在放大图片…",
    upscale_import: "正在放置结果…",
    upscale_cancelled: "已取消",
    upscale_reuse: "放置已有结果（不重新生成）",
    upscale_done_new: "已打开新文档，尺寸 {width} × {height} 像素。",
    upscale_done_fit:
      "已贴合原图大小。智能对象内保留 {width} × {height} 像素的结果。",
    upscale_failed_capture: "文档导出失败：",
    upscale_failed_generate: "图片上传或放大请求失败：",
    upscale_failed_import: "结果放置失败，可重新放置已有结果：",
    upscale_no_document: "请先打开 Photoshop 文档",
    upscale_source_changed:
      "来源文档已关闭或尺寸改变。请重新生成，或将已有结果放到新文档。",
    upscale_missing_key: "请先在设置中填写 Fal API Key",
    upscale_empty_result: "未获得可用的放大图片",
    tool_layer_decomposition: "图层分离",
    layer_decomposition_prompt: "分离要求（可选）",
    layer_decomposition_capture: "正在读取文档…",
    layer_decomposition_generate: "正在分离图层…",
    layer_decomposition_import: "正在导入图层…",
    layer_decomposition_done: "已导入 {count} 个图层",
    layer_decomposition_cancelled: "已取消",
    layer_decomposition_retry: "重新导入已有结果",
    layer_decomposition_failed_capture: "文档合成图导出失败：",
    layer_decomposition_failed_generate: "图片上传或模型请求失败：",
    layer_decomposition_failed_import: "返回图层下载或导入失败：",
    label_gpt_variant: "模型版本",
    label_gpt_background: "背景",
    label_gpt_count: "输出数量",
    option_background_auto: "自动",
    option_background_opaque: "不透明",
    option_background_transparent: "透明",
    // Tabs
    tab_edit: "编辑",
    tab_generate: "生成",
    tab_tools: "工具",

    // Edit Tab
    label_model: "模型",
    label_ref_images: "参考图",
    label_width: "宽度",
    label_height: "高度",
    label_prompt: "提示词",
    placeholder_prompt: "描述你想生成的图像...",
    label_advanced: "更多选项",
    label_optimize_prompt: "提示词优化",
    label_auto_size: "自动调整尺寸",
    label_feather: "蒙版羽化",
    label_mask_mode: "创建蒙版",
    label_create_auto_mask: "自动",
    label_create_result_mask: "显示",
    label_create_hidden_mask: "隐藏",
    label_no_mask: "无",
    label_quantity: "数量",
    label_channel: "渠道",
    option_channel_standard: "标准",
    option_channel_ext: "普通",
    option_channel_official: "官方",
    option_channel_vip: "VIP",
    option_channel_vt: "VT（备用线路）",
    option_channel_cl_1k: "CL · 1K",
    option_channel_cl_2k: "CL · 2K",
    option_channel_cl_4k: "CL · 4K",
    option_channel_vip_4k: "VIP · 4K",
    tooltip_gpt_variant_flare: "速度更快，适合日常快速出图与迭代",
    tooltip_gpt_variant_sunburst: "细节表现与编辑一致性更强，生成略慢",
    tooltip_gpt_variant_economy: "按张固定低价（仅 1K），适合低成本试稿",
    tooltip_flux3_variant_standard: "标准主力版本，画质与细节更完整",
    tooltip_flux3_variant_klein: "轻量低价版本（约标准版 1/5 价格），生成更快",
    tooltip_channel_apimart_gpt26_ext:
      "按分辨率固定低价，参考图与质量不加价；不支持透明背景与多张",
    tooltip_channel_apimart_gpt26_official:
      "直连官方按 Token 计费（价格较高）；支持透明背景与一次多张",
    tooltip_channel_apimart_nb_ext: "按分辨率固定低价，性价比更高",
    tooltip_channel_apimart_nb_official:
      "直连官方按 Token 计费，高分辨率成本较高但线路更稳",
    tooltip_channel_grsai_gpt26_standard:
      "按次低价线路（600 积分/次），不支持切换质量档位",
    tooltip_channel_grsai_gpt26_flare:
      "高速高配线路（2000 积分/次），支持质量档位",
    tooltip_channel_grsai_gpt26_sunburst:
      "高细节高配线路（2400 积分/次），支持质量档位",
    tooltip_channel_apimart_grok_ext:
      "第三方扩展线路，仅支持文生图（单次最多 12 张）",
    tooltip_channel_apimart_grok_official:
      "官方线路，支持参考图编辑、1K/2K 分辨率与质量选择",
    prompt_generate_x_images: "生成{0}张图片。",
    label_layer_color: "图层颜色",
    label_ratio: "比例",
    btn_follow_selection: "跟随选区",
    option_disabled: "禁用",
    option_enabled: "启用",
    option_standard: "标准",
    option_on: "开启",
    option_off: "关闭",
    btn_generate: "生成图像",
    btn_generating: "生成中...",
    btn_cancel_generate: "取消生成",
    btn_placing: "正在回填...",
    progress_placing_generated_image: "正在放置生成的图片，请稍后……",
    history_place_generated_image: "放置生成的图片",
    btn_sync_selection: "同步选区",
    label_results: "生成结果",
    label_results_pending: "生成结果（有新结果）",
    task_status_running: "生成中",
    task_status_completed: "完成",
    task_status_failed: "失败",
    task_status_cancelled: "已取消",
    task_status_doc_closed: "文档已关闭",
    task_result_count: "{count} 个结果",
    btn_switch_document: "切换到文档",
    btn_clear_task: "清除",
    task_type_erase: "擦除",
    task_summary_running: "{count} 个任务处理中",
    task_summary_completed: "{count} 个任务已完成",
    task_open_hint: "点击打开任务中心",
    task_filter_label: "任务筛选",
    task_filter_all: "全部",
    task_filter_current: "当前文档",
    task_document_current: "当前文档",
    task_document_open: "已打开",
    task_empty_title: "这里还没有任务",
    task_empty_description: "开始生成后，进度和结果会出现在这里。",
    task_result_alt: "生成结果 {index}",
    task_quick_view_hint: "打开任务中心",

    // Settings tabs
    tab_settings_general: "通用",
    tab_settings_models: "模型管理",

    // Settings
    title_settings: "设置",
    label_api_keys: "API 密钥",
    label_provider_api_key: "{provider} 密钥",
    label_modelscope: "魔搭 (ModelScope)",
    placeholder_api_key: "请输入 API Key",
    label_ratio_presets: "选区比例限制",
    checkbox_adjust_ratio: "调整选区比例",
    info_ratio_lock: "关闭后可自由输入任意尺寸",
    label_task_history: "任务历史",
    checkbox_persist_task_history: "持久化任务历史",
    info_persist_task_history:
      "保存任务信息、生成图片和对齐参考。插件重载或 Photoshop 重启后仍可恢复；关闭后会清理已保存的历史缓存。",
    label_task_history_retention: "自动过期时间",
    info_task_history_retention: "过期任务会从任务中心和插件缓存中自动移除。",
    option_retention_1h: "1 小时",
    option_retention_6h: "6 小时",
    option_retention_12h: "12 小时",
    option_retention_24h: "24 小时（推荐）",
    option_retention_3d: "3 天",
    option_retention_7d: "7 天",
    option_retention_30d: "30 天",
    label_alignment_behavior: "自动对齐",
    option_alignment_fast: "快速",
    option_alignment_precise: "精准（推荐）",
    option_alignment_extreme: "极致",
    info_alignment_fast:
      "每次放置使用 640px 采样与轻量精修，速度最快。旧任务不会超过其已保存的参考分辨率。",
    info_alignment_precise:
      "每次放置使用最高 1024px 多分辨率精修，在速度和精度之间取得平衡。",
    info_alignment_extreme:
      "每次放置使用任务已保存的最高分辨率与最细精修；旧任务参考不足 1536px 时不会伪造清晰度。",
    checkbox_force_registration: "强制应用低置信度对齐结果（实验）",
    info_force_registration:
      "任务中心每次放置都读取当前开关。开启后，质量门槛未通过但算法已估计出有效变换时仍会应用；完全无法匹配时不会强制。",
    checkbox_post_placement_verification: "应用后复检并微调（实验）",
    info_post_placement_verification:
      "对齐应用后重新采样，只补偿有明确改善的残余 X/Y 亚像素平移，再记录最终残差。速度较慢。",
    checkbox_local_deformation_alignment: "启用局部非刚性对齐（实验）",
    info_local_deformation_alignment:
      "全局对齐后，从未改变的结构区域估计平滑局部形变，并以可重置的智能对象 Warp 应用。仅在整图复检确有改善时保留，速度很慢。",
    checkbox_photometric_correction: "自动匹配亮度与颜色（实验）",
    info_photometric_correction:
      "只用未改变区域估计，并作为可编辑曲线智能滤镜应用到生成图层。任务中心每次放置都读取当前开关。",
    checkbox_force_photometric_correction: "强制应用亮度与颜色结果（实验）",
    info_force_photometric_correction:
      "越过光度模型的质量验收，用于对比测试；几何失败、强制几何、采样不稳定或无有效模型时仍不会应用。",
    label_photometric_scope: "校正范围",
    option_photometric_auto: "自动（推荐）",
    option_photometric_luminance: "仅明暗与对比度",
    option_photometric_color: "明暗与完整颜色",
    info_photometric_auto:
      "自动选择能通过独立验证的最简单模型，避免不必要的颜色变化。",
    info_photometric_luminance:
      "统一校正三个通道，只调整亮度、黑位和全局对比度。",
    info_photometric_color:
      "允许分别校正 RGB 通道，可处理白平衡、色温、色偏和部分饱和度变化。",
    placeholder_new_ratio: "如 16:9",
    btn_add: "添加",
    btn_reset: "重置",
    btn_cancel: "取消",
    btn_back: "返回",
    btn_confirm: "确定",
    confirm_cancel_title: "取消生成",
    confirm_cancel_message: "确定要取消当前生成任务吗？",
    btn_save: "保存",
    label_language: "语言/Language",
    checkbox_show_provider_prefix: "显示供应商前缀",

    label_negative_prompt: "负面提示词",
    placeholder_negative_prompt: "不想出现的内容...",
    label_steps: "采样步数",
    label_max_size: "尺寸最大值",
    label_resolution: "分辨率",
    label_quality: "质量",
    option_quality_auto: "自动",
    option_quality_low: "低",
    option_quality_medium: "标准",
    option_quality_high: "高质量",
    option_quality_xhigh: "超高",
    option_quality_max: "最高",
    label_kie: "KIE",
    label_grsai: "Grsai",
    label_apimart: "APIMart",
    label_bailian: "阿里云百炼",
    label_volcengine: "火山引擎",
    label_google_search: "Google 搜索",
    label_mj_version: "模型版本",
    label_mj_stylize: "风格化",
    label_mj_speed: "生成速度",
    label_mj_image_weight: "参考图权重",
    label_mj_raw: "原始风格",
    label_mj_chaos: "变化程度",
    label_mj_weird: "怪异程度",
    label_mj_tile: "无缝平铺",
    label_mj_repeat: "生成批次",
    option_mj_speed_relax: "省钱",
    option_mj_speed_fast: "快速",
    option_mj_speed_turbo: "极速",
    option_mj_quality_quarter: "最低（0.25）",
    option_mj_quality_half: "省时（0.5）",
    option_mj_quality_standard: "标准（1）",
    option_mj_quality_high: "高质量（2）",
    info_mj_repeat_speed: "省钱模式仅支持 1 批；切换到快速或极速后可增加批次。",
    label_fal: "fal",

    // Generate Tab (placeholder)
    msg_generate_wip: "🚧 文生图功能开发中...",

    // Tools Tab
    msg_tools_wip: "🛠️ 工具功能开发中...",
    label_tool_select: "选择工具",

    // Error messages
    error_no_prompt: "请输入提示词",
    error_too_many_ref_images: "参考图超出上限（当前 {count} 张，最多 {max} 张），请先移除多余图片",
    error_no_api_key: "请先在设置中配置 API Key",
    error_no_images: "API 未返回任何图片",
    error_no_selection: "当前无有效选区",
    error_capture_selection_failed:
      "无法读取当前选区，已取消生成以避免提交错误的图片",
    tool_registration_lab_name: "对齐测试（开发）",
    tool_registration_lab_desc: "测试高级图像对齐及其诊断参数",
    registration_lab_hint:
      "选择两个图层：上层为修改后图片，下层为固定不动的原图。无需铺满画布，可尺寸不同、带透明边缘或位置有偏移，但需与原图范围保留部分重叠。",
    registration_sampling_max_edge: "精修采样最大边（主链路默认 1024）",
    registration_max_keypoints: "最大特征点",
    registration_ratio_threshold: "匹配比率阈值",
    registration_inlier_threshold: "内点误差阈值",
    registration_min_coverage: "最小覆盖率",
    registration_anisotropic_refinement: "启用非等比微调（主链路默认开启）",
    registration_max_anisotropy: "最大 X/Y 比例差",
    registration_apply_transform: "分析成功后变换上层",
    registration_run: "分析对齐",
    registration_requires_ps_244: "高级对齐需要 Photoshop 24.4 或更高版本。",
    registration_select_two_layers:
      "请只选择两个图层（上层修改后、下层原图）。",
    registration_full_canvas_required:
      "无法读取图层像素，请确认两个图层仍与当前文档相交。",
    registration_reference_too_small: "原图图层的有效边界太小，无法进行配准。",
    registration_applied: "分析通过，已变换上层。",
    registration_analysis_success: "分析通过，未修改图层。",
    registration_analysis_failed: "置信度不足，未应用变换",
    tool_auto_mask_lab_name: "自动蒙版测试（开发）",
    tool_auto_mask_lab_desc: "对齐原图与修改图并检测变化区域",
    auto_mask_lab_hint:
      "选择两个图层：上层为修改后图片，下层为原图。先分析变化区域；勾选应用后，会对齐上层并用变化区域替换其现有图层蒙版。分析不可靠时不会修改文档。",
    auto_mask_sensitivity: "变化检测灵敏度",
    auto_mask_expand: "区域扩张（分析像素）",
    auto_mask_feather: "区域羽化（分析像素）",
    auto_mask_min_component: "最小连续区域",
    auto_mask_group_radius: "碎片聚合半径（分析像素）",
    auto_mask_apply_result: "分析通过后对齐上层并应用自动蒙版",
    auto_mask_run: "分析自动蒙版",
    auto_mask_applied: "分析通过，已对齐上层并应用自动蒙版。",
    auto_mask_analysis_success: "分析通过，未修改图层。可勾选应用后再次运行。",
    auto_mask_registration_failed: "对齐置信度不足，未生成或应用蒙版。",
    auto_mask_safe_fallback: "自动蒙版不可靠，已安全回退且未修改文档",
    error_no_layers_selected: "未选中任何图层",
    error_generate_failed: "生成失败",
    error_place_failed: "上图失败",
    error_switch_document_failed: "切换文档失败",
    error_open_task_center_failed: "打开任务中心失败",
    error_open_task_center_unavailable:
      "任务中心面板权限尚未生效。请在 UXP Developer Tool 中先 Unload，再 Load 插件；如果仍然失败，请确认 Photoshop 版本不低于 23.3。",
    error_save_failed: "保存设置失败",
    error_export_layer_failed: "图层导出失败",

    // Model Manager Panel
    title_model_manager: "模型管理",
    label_provider_management: "供应商管理",
    info_provider_management:
      "关闭供应商会隐藏其所有模型和 API 密钥设置；重新开启后恢复原有的单模型状态。",
    label_model_visibility: "模型可见性",
    info_model_visibility: "关闭的模型将不会在主面板的模型选择器中显示",
    info_no_available_models: "暂无可用模型，请在模型管理中开启供应商。",
    label_default_models: "默认模型",
    label_default_edit_model: "编辑 Tab",
    label_default_gen_model: "生成 Tab",
    info_model_manager_tip: "设置更改后，主面板将在下次打开时生效",
    // Quick Save Tool
    tool_quick_save_name: "快速保存",
    tool_quick_save_desc: "一键将当前文档保存到指定目录。",
    label_format: "图片格式",
    label_file_naming: "命名规则",
    label_save_targets: "保存目录",
    btn_add_target: "添加保存目录",
    btn_run_tool: "运行工具",
    btn_running: "运行中...",
    option_doc_name: "文档名",
    option_timestamp: "时间戳",
    option_doc_time: "文档名_时间戳",
    btn_save_to: "保存到此目录",
    btn_delete: "删除",
    msg_saved: "已保存到 {path}",
    error_no_doc: "无活动文档",
    error_no_target: "请先添加保存目录",
    error_invalid_target: "目录无效",

    // Image Erase Tool
    tool_image_erase_name: "图像擦除",
    tool_image_erase_desc: "涂抹要移除的区域，AI 自动擦除并填补。",
    label_erase_model: "擦除模型",
    label_erase_mask_layer: "图像擦除遮罩",
    btn_start_draw_mask: "开始绘制遮罩",
    btn_use_existing_selection: "使用现有选区",
    title_erase_drawing: "正在绘制擦除遮罩",
    erase_drawing_hint: "用画笔涂抹要移除的区域，完成后点击「确定」提交。",
    title_erase_adjust_selection: "调整选区",
    erase_adjust_selection_hint:
      "拖动「大小」滑块调整选区（右扩、左缩），完成后点击「确定」提交。",
    label_selection_size: "大小",
    label_selection_smooth: "平滑",
    label_finegrain_mode: "模式",
    option_finegrain_mode_express: "快速",
    option_finegrain_mode_standard: "标准",
    option_finegrain_mode_premium: "高级",
    btn_erase_cancel: "取消",
    btn_erase_confirm: "确定",
    btn_erase_confirming: "提交中...",
    error_no_erase_model: "请先选择擦除模型",
    info_no_available_erase_models:
      "暂无可用擦除模型，请在模型管理中开启对应供应商。",
    error_provider_disabled: "供应商已关闭",
    error_resume_account_mismatch:
      "无法确认原提交账号，请恢复原 API Key 后再查询。",
    error_no_erase_paint: "请先涂抹要移除的区域",
    error_no_selection_for_erase:
      "当前没有选区。你可以使用「开始绘制遮罩」，也可以自行创建一个选区后再点击此按钮。",
    error_erase_failed: "擦除失败",

    // ComfyUI
    tab_settings_comfyui: "ComfyUI",
    comfy_enable: "启用 ComfyUI",
    comfy_server_url: "服务地址",
    comfy_token: "访问令牌（可选）",
    comfy_placeholder_token: "请输入 Bearer Token",
    comfy_btn_test: "测试连接",
    comfy_btn_sync: "同步工作流",
    comfy_btn_import: "导入 API JSON",
    comfy_workflows_title: "工作流",
    comfy_workflows_empty: "暂无工作流",
    comfy_source_synced: "已同步",
    comfy_source_imported: "本地导入",
    comfy_btn_preflight: "检查",
    comfy_status_connected_bridge: "已连接（Bridge）",
    comfy_status_connected_vanilla: "已连接（标准模式）",
    comfy_status_synced: "已同步 {count} 个工作流",
    comfy_status_imported: "已导入：{name}",
    comfy_preflight_ok: "检查通过",
    comfy_preflight_missing_nodes: "缺少节点：{nodes}",
    comfy_preflight_missing_models: "缺少模型：{models}",
    comfy_error_invalid_json: "JSON 格式无效",
    comfy_error_ui_workflow_format:
      "检测到 ComfyUI 界面工作流格式，请使用 ComfyUI 的「Export (API)」导出或在 ComfyUI 中一键同步",
    comfy_error_invalid_api_prompt: "无效的 ComfyUI API 工作流文件",
    comfy_error_video_workflow: "该工作流输出为视频，不支持导入到 Photoshop",
    comfy_error_audio_workflow: "该工作流输出为音频，不支持导入到 Photoshop",
    comfy_error_3d_workflow: "该工作流输出为 3D 模型，不支持导入到 Photoshop",
    comfy_error_no_image_output: "该工作流未包含图片或遮罩输出，不支持导入到 Photoshop",
    comfy_error_workflow_not_found: "未找到对应的 ComfyUI 工作流",
    comfy_error_missing_required_layer: "请先选择必需图层：{label}",
    comfy_layer_auto_none: "自动 / 无",
    comfy_btn_refresh_layers: "刷新图层",
    comfy_stage_uploading: "上传中",
    comfy_stage_queued: "排队中",
    comfy_stage_queued_pos: "排队中（队列 {pos}）",
    comfy_stage_executing: "执行中",
    comfy_stage_downloading: "下载结果中",
    comfy_live_preview_alt: "实时预览",
    comfy_place_outputs: "放置工作流结果",
    label_prompt_optional: "提示词（可选）",
    placeholder_prompt_optional: "可选提示词...",

    btn_close: "关闭",
  },

  en: {
    task_hint_credentials:
      "Check this provider's API key and access permissions.",
    task_hint_rate_limit:
      "The provider is rate limiting requests. Retry later; existing tasks can be queried again.",
    task_hint_network:
      "Check the network. Query existing tasks before submitting another generation.",
    task_hint_provider:
      "Review the error above, request parameters, and provider task status.",
    task_stage_capture: "Preparing input",
    task_stage_generate: "Uploading / generating",
    task_stage_poll: "Querying remote result",
    task_elapsed: "{seconds}s elapsed",
    task_copy_parameters: "Copy parameters",
    task_save_result: "Save image",
    history_cache_usage: "Result cache limit · approximately {size} MB used",
    history_cache_limit_hint:
      "New image caching pauses at the limit. Existing results are retained. Increase the limit or remove tasks; save important results separately.",
    task_load_results: "Load saved results",
    task_import_layers: "Import layer group",
    task_interrupted_query:
      "The previous session ended. Resume querying the existing task without submitting again.",
    task_interrupted_unknown:
      "The previous session ended before a task ID was saved. Check the provider before generating again.",
    task_resume_query: "Resume result query",
    task_bind_current: "Associate with current document",
    history_issue_save:
      "History could not be saved. Keep the panel open and retry.",
    history_issue_restore:
      "History could not be restored. Original cache files have been preserved.",
    history_issue_partial:
      "Some history or cached images are unavailable. Recoverable results have been retained.",
    history_retry: "Retry history",
    panel_error_title: "This panel encountered an error",
    panel_error_hint:
      "Try restoring this panel. If it fails again, copy the diagnostics below for support.",
    panel_error_retry: "Restore panel",
    tool_upscale: "AI Upscale",
    upscale_destination: "Output destination",
    upscale_new_document: "New document (full resolution)",
    upscale_fit_original: "Fit original image size",
    upscale_param_upscaleFactor: "Scale",
    upscale_param_noiseScale: "Noise strength",
    upscale_param_upscaleMode: "Mode",
    upscale_param_upscalePrecisionModel: "Precision model",
    upscale_param_upscaleCreativeModel: "Creative model",
    upscale_param_upscaleGenerativeModel: "Generative model",
    upscale_param_faceEnhancement: "Face enhancement",
    upscale_param_upscaleCreativity: "Creativity",
    upscale_param_colorPreservation: "Preserve colors",
    upscale_param_enhancementStrength: "Enhancement strength",
    upscale_param_preserveAlpha: "Preserve transparency",
    upscale_param_upscaleResemblance: "Resemblance",
    upscale_param_upscaleDetail: "Detail",
    upscale_param_falBriaExactFactor: "Scale",
    upscale_param_falBriaExactSharpness: "Sharpness",
    upscale_param_falKandinskyImgSrFactor: "Scale",
    upscale_param_falKandinskyImgSrCreativity: "Creativity",
    upscale_option_precision: "Precision",
    upscale_option_creative: "Creative",
    upscale_option_generative: "Generative",
    upscale_option_low: "Low",
    upscale_option_medium: "Medium",
    upscale_option_high: "High",
    upscale_capture: "Reading document…",
    upscale_generate: "Upscaling image…",
    upscale_import: "Placing result…",
    upscale_cancelled: "Cancelled",
    upscale_reuse: "Place existing result (no regeneration)",
    upscale_done_new: "Opened a new document at {width} × {height} pixels.",
    upscale_done_fit:
      "Fitted to original size. The smart object retains the {width} × {height} pixel result.",
    upscale_failed_capture: "Document export failed:",
    upscale_failed_generate: "Upload or upscale request failed:",
    upscale_failed_import:
      "Placement failed. You can place the existing result again:",
    upscale_no_document: "Open a Photoshop document first",
    upscale_source_changed:
      "The source document was closed or resized. Generate again, or place the existing result in a new document.",
    upscale_missing_key: "Enter your Fal API Key in Settings first",
    upscale_empty_result: "No usable upscale image was returned",
    tool_layer_decomposition: "Layer Decomposition",
    layer_decomposition_prompt: "Decomposition prompt (optional)",
    layer_decomposition_capture: "Reading document...",
    layer_decomposition_generate: "Separating layers...",
    layer_decomposition_import: "Importing layers...",
    layer_decomposition_done: "Imported {count} layers",
    layer_decomposition_cancelled: "Cancelled",
    layer_decomposition_retry: "Retry importing result",
    layer_decomposition_failed_capture: "Document export failed:",
    layer_decomposition_failed_generate:
      "Image upload or model request failed:",
    layer_decomposition_failed_import: "Layer download or import failed:",
    label_gpt_variant: "Model variant",
    label_gpt_background: "Background",
    label_gpt_count: "Output count",
    option_background_auto: "Auto",
    option_background_opaque: "Opaque",
    option_background_transparent: "Transparent",
    // Tabs
    tab_edit: "Edit",
    tab_generate: "Generate",
    tab_tools: "Tools",

    // Edit Tab
    label_model: "Model",
    label_ref_images: "Reference Images",
    label_width: "Width",
    label_height: "Height",
    label_prompt: "Prompt",
    placeholder_prompt: "Describe the image you want to generate...",
    label_advanced: "More Options",
    label_optimize_prompt: "Prompt Optimization",
    label_auto_size: "Auto Size Adjust",
    label_feather: "Mask Feather",
    label_mask_mode: "Create Mask",
    label_create_auto_mask: "Auto",
    label_create_result_mask: "Show",
    label_create_hidden_mask: "Hide",
    label_no_mask: "None",
    label_quantity: "Quantity",
    label_channel: "Channel",
    option_channel_standard: "Standard",
    option_channel_ext: "Standard",
    option_channel_official: "Official",
    option_channel_vip: "VIP",
    option_channel_vt: "VT (Backup)",
    option_channel_cl_1k: "CL · 1K",
    option_channel_cl_2k: "CL · 2K",
    option_channel_cl_4k: "CL · 4K",
    option_channel_vip_4k: "VIP · 4K",
    tooltip_gpt_variant_flare: "Faster generation, suited for rapid iteration",
    tooltip_gpt_variant_sunburst:
      "Stronger detail and edit consistency, slightly slower",
    tooltip_gpt_variant_economy:
      "Flat low per-image rate (1K only), ideal for quick drafts",
    tooltip_flux3_variant_standard:
      "Standard flagship tier with fuller detail and fidelity",
    tooltip_flux3_variant_klein:
      "Lightweight low-cost tier (~1/5 the price), faster generation",
    tooltip_channel_apimart_gpt26_ext:
      "Flat low price by resolution; extra refs & quality add no cost; no transparent background or multi-image",
    tooltip_channel_apimart_gpt26_official:
      "Official token-billed route (higher cost); supports transparent background and multiple outputs",
    tooltip_channel_apimart_nb_ext:
      "Flat low price by resolution, more cost-effective",
    tooltip_channel_apimart_nb_official:
      "Official token-billed route; higher cost at high resolutions with official stability",
    tooltip_channel_grsai_gpt26_standard:
      "Low-cost flat route (600 credits/run); quality selector unavailable",
    tooltip_channel_grsai_gpt26_flare:
      "Fast higher-tier route (2000 credits/run) with quality options",
    tooltip_channel_grsai_gpt26_sunburst:
      "High-detail route (2400 credits/run) with quality options",
    tooltip_channel_apimart_grok_ext:
      "Extended route, text-to-image only (up to 12 images)",
    tooltip_channel_apimart_grok_official:
      "Official route supporting image editing, 1K/2K resolution, and quality selection",
    prompt_generate_x_images: "Generate {0} images.",
    label_layer_color: "Layer Color",
    label_ratio: "Ratio",
    btn_follow_selection: "Follow Selection",
    option_disabled: "Disabled",
    option_enabled: "Enabled",
    option_standard: "Standard",
    option_on: "On",
    option_off: "Off",
    btn_generate: "Generate",
    btn_generating: "Generating...",
    btn_cancel_generate: "Cancel",
    btn_placing: "Placing...",
    progress_placing_generated_image: "Placing generated image, please wait…",
    history_place_generated_image: "Place Generated Image",
    btn_sync_selection: "Sync Selection",
    label_results: "Results",
    label_results_pending: "Results (New)",
    task_status_running: "Running",
    task_status_completed: "Completed",
    task_status_failed: "Failed",
    task_status_cancelled: "Cancelled",
    task_status_doc_closed: "Document Closed",
    task_result_count: "{count} results",
    btn_switch_document: "Switch",
    btn_clear_task: "Clear",
    task_type_erase: "Erase",
    task_summary_running: "{count} tasks processing",
    task_summary_completed: "{count} tasks completed",
    task_open_hint: "Open Task Center",
    task_filter_label: "Task filter",
    task_filter_all: "All",
    task_filter_current: "Current document",
    task_document_current: "Current document",
    task_document_open: "Open",
    task_empty_title: "No tasks yet",
    task_empty_description: "Generation progress and results will appear here.",
    task_result_alt: "Generated result {index}",
    task_quick_view_hint: "Open Task Center",

    // Settings tabs
    tab_settings_general: "General",
    tab_settings_models: "Models",

    // Settings
    title_settings: "Settings",
    label_api_keys: "API Keys",
    label_provider_api_key: "{provider} API Key",
    label_modelscope: "ModelScope",
    placeholder_api_key: "Enter API Key",
    label_ratio_presets: "Selection Ratio Limit",
    checkbox_adjust_ratio: "Adjust Selection Ratio",
    info_ratio_lock: "Disable for custom dimensions",
    label_task_history: "Task History",
    checkbox_persist_task_history: "Persist task history",
    info_persist_task_history:
      "Stores task metadata, generated images, and alignment references across plugin reloads and Photoshop restarts. Disabling clears the saved history cache.",
    label_task_history_retention: "Automatic expiration",
    info_task_history_retention:
      "Expired tasks are removed automatically from the Task Center and plugin cache.",
    option_retention_1h: "1 hour",
    option_retention_6h: "6 hours",
    option_retention_12h: "12 hours",
    option_retention_24h: "24 hours (Recommended)",
    option_retention_3d: "3 days",
    option_retention_7d: "7 days",
    option_retention_30d: "30 days",
    label_alignment_behavior: "Automatic Alignment",
    option_alignment_fast: "Fast",
    option_alignment_precise: "Precise (Recommended)",
    option_alignment_extreme: "Extreme",
    info_alignment_fast:
      "Uses 640px sampling and lightweight refinement on every placement. Existing tasks cannot exceed their saved reference resolution.",
    info_alignment_precise:
      "Uses up to 1024px multi-resolution refinement on every placement, balancing speed and accuracy.",
    info_alignment_extreme:
      "Uses the task's highest saved resolution and finest refinement; existing references below 1536px are never artificially upscaled.",
    checkbox_force_registration:
      "Force low-confidence alignment results (experimental)",
    info_force_registration:
      "Every Task Center placement reads the current switch. Applies an estimated transform even when quality checks reject it; no transform is forced when matching fails completely.",
    checkbox_post_placement_verification:
      "Verify and refine after applying (experimental)",
    info_post_placement_verification:
      "Resamples the applied result, corrects only residual X/Y subpixel translation with clear evidence, then logs the final residual. Slower.",
    checkbox_local_deformation_alignment:
      "Enable local non-rigid alignment (experimental)",
    info_local_deformation_alignment:
      "After global alignment, estimates a smooth local deformation from unchanged structure and applies it as a resettable Smart Object Warp. Keeps it only when full-frame verification improves. Very slow.",
    checkbox_photometric_correction:
      "Match brightness and color automatically (experimental)",
    info_photometric_correction:
      "Estimates only from unchanged regions and applies an editable Curves Smart Filter to the generated layer. Every Task Center placement reads the current switch.",
    checkbox_force_photometric_correction:
      "Force brightness and color result (experimental)",
    info_force_photometric_correction:
      "Bypasses photometric quality acceptance for comparison testing. It still will not apply after failed or forced geometry, unstable capture, or when no model exists.",
    label_photometric_scope: "Correction range",
    option_photometric_auto: "Auto (Recommended)",
    option_photometric_luminance: "Light and contrast only",
    option_photometric_color: "Light and full color",
    info_photometric_auto:
      "Selects the simplest model that passes independent validation to avoid unnecessary color shifts.",
    info_photometric_luminance:
      "Uses one mapping for all channels, changing only brightness, black point, and global contrast.",
    info_photometric_color:
      "Allows separate RGB mappings for white balance, temperature, color cast, and part of saturation differences.",
    placeholder_new_ratio: "e.g. 16:9",
    btn_add: "Add",
    btn_reset: "Reset",
    btn_cancel: "Cancel",
    btn_back: "Back",
    btn_confirm: "OK",
    confirm_cancel_title: "Cancel Generation",
    confirm_cancel_message:
      "Are you sure you want to cancel the current generation?",
    btn_save: "Save",
    label_language: "语言/Language",
    checkbox_show_provider_prefix: "Show provider prefix",

    label_negative_prompt: "Negative Prompt",
    placeholder_negative_prompt: "Unwanted content...",
    label_steps: "Steps",
    label_max_size: "Max Size",
    label_resolution: "Resolution",
    label_quality: "Quality",
    option_quality_auto: "Auto",
    option_quality_low: "Low",
    option_quality_medium: "Medium",
    option_quality_high: "High",
    option_quality_xhigh: "Extra High",
    option_quality_max: "Max",
    label_kie: "KIE",
    label_grsai: "Grsai",
    label_apimart: "APIMart",
    label_bailian: "Alibaba Cloud Model Studio",
    label_volcengine: "Volcengine Ark",
    label_google_search: "Google Search",
    label_mj_version: "Model Version",
    label_mj_stylize: "Stylize",
    label_mj_speed: "Generation Speed",
    label_mj_image_weight: "Image Weight",
    label_mj_raw: "Raw Style",
    label_mj_chaos: "Variety",
    label_mj_weird: "Weirdness",
    label_mj_tile: "Seamless Tile",
    label_mj_repeat: "Batches",
    option_mj_speed_relax: "Economy",
    option_mj_speed_fast: "Fast",
    option_mj_speed_turbo: "Turbo",
    option_mj_quality_quarter: "Lowest (0.25)",
    option_mj_quality_half: "Economy (0.5)",
    option_mj_quality_standard: "Standard (1)",
    option_mj_quality_high: "High (2)",
    info_mj_repeat_speed:
      "Economy mode supports one batch. Switch to Fast or Turbo for multiple batches.",
    label_fal: "fal",

    // Generate Tab (placeholder)
    msg_generate_wip: "🚧 Text-to-image coming soon...",

    // Tools Tab
    msg_tools_wip: "🛠️ Tools coming soon...",
    label_tool_select: "Select Tool",

    // Error messages
    error_no_prompt: "Please enter a prompt",
    error_too_many_ref_images:
      "Too many reference images ({count}/{max}). Remove extra images first.",
    error_no_api_key: "Please configure API Key in settings",
    error_no_images: "API returned no images",
    error_no_selection: "No active selection",
    error_capture_selection_failed:
      "Could not read the current selection. Generation was cancelled to avoid submitting the wrong image.",
    tool_registration_lab_name: "Alignment Test (Dev)",
    tool_registration_lab_desc:
      "Test advanced image alignment and its diagnostics",
    registration_lab_hint:
      "Select two layers: processed on top and the fixed original below. They need not fill the canvas and may differ in size, transparency, or position, but must retain some overlap with the original bounds.",
    registration_sampling_max_edge:
      "Refinement sample max edge (production default: 1024)",
    registration_max_keypoints: "Maximum keypoints",
    registration_ratio_threshold: "Match ratio threshold",
    registration_inlier_threshold: "Inlier error threshold",
    registration_min_coverage: "Minimum coverage",
    registration_anisotropic_refinement:
      "Enable non-uniform scale refinement (enabled in production)",
    registration_max_anisotropy: "Maximum X/Y scale difference",
    registration_apply_transform: "Transform top layer after success",
    registration_run: "Analyze alignment",
    registration_requires_ps_244:
      "Advanced alignment requires Photoshop 24.4 or later.",
    registration_select_two_layers:
      "Select exactly two layers (processed on top, original below).",
    registration_full_canvas_required:
      "Could not read layer pixels. Ensure both layers still intersect the current document.",
    registration_reference_too_small:
      "The original layer bounds are too small for registration.",
    registration_applied: "Analysis passed and the top layer was transformed.",
    registration_analysis_success: "Analysis passed; no layer was changed.",
    registration_analysis_failed:
      "Confidence too low; transform was not applied",
    tool_auto_mask_lab_name: "Automatic Mask Test (Dev)",
    tool_auto_mask_lab_desc:
      "Align original and edited layers, then detect changed regions",
    auto_mask_lab_hint:
      "Select two layers: edited on top and original below. Analyze first; when Apply is enabled, the tool aligns the top layer and replaces its existing layer mask with the detected changes. Unreliable analysis leaves the document unchanged.",
    auto_mask_sensitivity: "Change sensitivity",
    auto_mask_expand: "Region expansion (analysis px)",
    auto_mask_feather: "Region feather (analysis px)",
    auto_mask_min_component: "Minimum connected region",
    auto_mask_group_radius: "Fragment grouping radius (analysis px)",
    auto_mask_apply_result: "Align top layer and apply mask after acceptance",
    auto_mask_run: "Analyze automatic mask",
    auto_mask_applied: "Analysis passed; alignment and automatic mask applied.",
    auto_mask_analysis_success:
      "Analysis passed without changing layers. Enable Apply and run again to test it.",
    auto_mask_registration_failed:
      "Alignment confidence was insufficient; no mask was generated or applied.",
    auto_mask_safe_fallback:
      "Automatic mask was unreliable; safely fell back without changing the document",
    error_no_layers_selected: "No layers selected",
    error_generate_failed: "Generation failed",
    error_place_failed: "Failed to place image",
    error_switch_document_failed: "Failed to switch document",
    error_open_task_center_failed: "Failed to open Task Center",
    error_open_task_center_unavailable:
      "The Task Center panel permission is not active. Unload and then Load the plugin in UXP Developer Tool. If it still fails, make sure Photoshop is version 23.3 or later.",
    error_save_failed: "Failed to save settings",
    error_export_layer_failed: "Layer export failed",

    // Model Manager Panel
    title_model_manager: "Model Manager",
    label_provider_management: "Provider Management",
    info_provider_management:
      "Disabling a provider hides all of its models and API key settings. Per-model visibility is restored when it is re-enabled.",
    label_model_visibility: "Model Visibility",
    info_model_visibility:
      "Hidden models won't appear in the main panel's model selector",
    info_no_available_models:
      "No models are available. Enable a provider in Model Management.",
    label_default_models: "Default Models",
    label_default_edit_model: "Edit Tab",
    label_default_gen_model: "Generate Tab",
    info_model_manager_tip:
      "Changes will take effect when the main panel is reopened",
    // Quick Save Tool
    tool_quick_save_name: "Quick Save",
    tool_quick_save_desc:
      "Quickly save current document to configured folders.",
    label_format: "Format",
    label_file_naming: "File Naming",
    label_save_targets: "Save Targets",
    btn_add_target: "Add Save Target",
    btn_run_tool: "Run Tool",
    btn_running: "Running...",
    option_doc_name: "Doc Name",
    option_timestamp: "Timestamp",
    option_doc_time: "Doc Name_Timestamp",
    btn_save_to: "Save to this folder",
    btn_delete: "Delete",
    msg_saved: "Saved to {path}",
    error_no_doc: "No active document",
    error_no_target: "Please add a save target first",
    error_invalid_target: "Invalid target folder",

    // Image Erase Tool
    tool_image_erase_name: "Image Erase",
    tool_image_erase_desc:
      "Paint over the area to remove; AI erases and fills it in.",
    label_erase_model: "Erase Model",
    label_erase_mask_layer: "Erase Mask",
    btn_start_draw_mask: "Start Drawing Mask",
    btn_use_existing_selection: "Use Existing Selection",
    title_erase_drawing: "Drawing Erase Mask",
    erase_drawing_hint:
      'Paint over the area you want removed, then click "OK" to submit.',
    title_erase_adjust_selection: "Adjust Selection",
    erase_adjust_selection_hint:
      'Drag "Size" to adjust the selection (right to expand, left to contract), then click "OK" to submit.',
    label_selection_size: "Size",
    label_selection_smooth: "Smooth",
    label_finegrain_mode: "Mode",
    option_finegrain_mode_express: "Express",
    option_finegrain_mode_standard: "Standard",
    option_finegrain_mode_premium: "Premium",
    btn_erase_cancel: "Cancel",
    btn_erase_confirm: "OK",
    btn_erase_confirming: "Submitting...",
    error_no_erase_model: "Please select an erase model first",
    info_no_available_erase_models:
      "No erase models are available. Enable the provider in Model Management.",
    error_provider_disabled: "Provider is disabled",
    error_resume_account_mismatch:
      "Cannot verify the original submission account. Restore the original API key before checking status.",
    error_no_erase_paint: "Please paint the area to remove first",
    error_no_selection_for_erase:
      'There\'s no active selection. You can use "Start Drawing Mask", or make a selection yourself and click this again.',
    error_erase_failed: "Erase failed",

    // ComfyUI
    tab_settings_comfyui: "ComfyUI",
    comfy_enable: "Enable ComfyUI",
    comfy_server_url: "Server URL",
    comfy_token: "Bearer Token (Optional)",
    comfy_placeholder_token: "Enter Bearer Token",
    comfy_btn_test: "Test Connection",
    comfy_btn_sync: "Sync Workflows",
    comfy_btn_import: "Import API JSON",
    comfy_workflows_title: "Workflows",
    comfy_workflows_empty: "No workflows",
    comfy_source_synced: "Synced",
    comfy_source_imported: "Imported",
    comfy_btn_preflight: "Preflight",
    comfy_status_connected_bridge: "Connected (Bridge)",
    comfy_status_connected_vanilla: "Connected (Standard)",
    comfy_status_synced: "Synced {count} workflows",
    comfy_status_imported: "Imported: {name}",
    comfy_preflight_ok: "Ready",
    comfy_preflight_missing_nodes: "Missing nodes: {nodes}",
    comfy_preflight_missing_models: "Missing models: {models}",
    comfy_error_invalid_json: "Invalid JSON file",
    comfy_error_ui_workflow_format:
      'UI workflow JSON detected. Export using ComfyUI "Export (API)" or sync from ComfyUI.',
    comfy_error_invalid_api_prompt: "Invalid ComfyUI API workflow JSON",
    comfy_error_video_workflow: "This workflow outputs video and cannot be imported into Photoshop",
    comfy_error_audio_workflow: "This workflow outputs audio and cannot be imported into Photoshop",
    comfy_error_3d_workflow: "This workflow outputs 3D assets and cannot be imported into Photoshop",
    comfy_error_no_image_output: "This workflow has no image or mask output for Photoshop",
    comfy_error_workflow_not_found: "ComfyUI workflow not found",
    comfy_error_missing_required_layer: "Please select required layer: {label}",
    comfy_layer_auto_none: "Auto / None",
    comfy_btn_refresh_layers: "Refresh layers",
    comfy_stage_uploading: "Uploading",
    comfy_stage_queued: "Queued",
    comfy_stage_queued_pos: "Queued (#{pos})",
    comfy_stage_executing: "Running",
    comfy_stage_downloading: "Downloading",
    comfy_live_preview_alt: "Live preview",
    comfy_place_outputs: "Place workflow outputs",
    label_prompt_optional: "Prompt (Optional)",
    placeholder_prompt_optional: "Optional prompt...",

    btn_close: "Close",
  },
};

let currentLang: LangCode = "zh";

/** Initialize plugin language from the Photoshop UI locale (zh → zh else en). */
export function initLanguageFromHost(): LangCode {
  try {
    const locale = uxp.host.uiLocale; // e.g. "zh_CN", "en_US"

    if (locale && locale.startsWith("zh")) {
      currentLang = "zh";
    } else {
      currentLang = "en";
    }

    console.log(`[Localization] PS语言: ${locale}, 插件语言: ${currentLang}`);
    return currentLang;
  } catch (e) {
    console.warn("[Localization] 无法获取宿主语言，使用默认中文", e);
    currentLang = "zh";
    return currentLang;
  }
}

export function setLanguage(lang: string): void {
  if (lang === "zh" || lang === "en") {
    currentLang = lang;
  }
}

export function getLanguage(): LangCode {
  return currentLang;
}

/** Translate a key, replacing `{param}` placeholders. */
export function t(
  key: string,
  params: Record<string, string | number> = {},
): string {
  const lang = translations[currentLang] || translations.zh;
  let text = lang[key] || translations.zh[key] || key;

  Object.keys(params).forEach((param) => {
    text = text.replace(
      new RegExp(`\\{${param}\\}`, "g"),
      String(params[param]),
    );
  });

  return text;
}

export function getAvailableLanguages(): { code: LangCode; name: string }[] {
  return [
    { code: "zh", name: "中文" },
    { code: "en", name: "English" },
  ];
}
