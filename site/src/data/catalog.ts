import type { SiteLocale } from "../i18n/locale";

export interface WorkflowItem {
  id: string;
  name: string;
  category: "generate" | "edit" | "utility";
  badgeZh: string;
  badgeEn: string;
  descZh: string;
  descEn: string;
}

export interface ComfyNodeItem {
  id: string;
  group: "bridge" | "media" | "prompt" | "video_audio";
  nameZh: string;
  nameEn: string;
  descZh: string;
  descEn: string;
}

export interface FaqItem {
  qZh: string;
  aZh: string;
  qEn: string;
  aEn: string;
}

export const BUNDLED_WORKFLOWS: readonly WorkflowItem[] = [
  {
    id: "henji_krea2_aesthetic",
    name: "Krea 2 Turbo",
    category: "generate",
    badgeZh: "生成 · INT8 · 8 步",
    badgeEn: "Generate · INT8 · 8 Steps",
    descZh: "高质感写实与摄影美学主模型，量化加速兼顾细节与速度。",
    descEn: "Photorealistic aesthetic generation accelerated with INT8 8-step inference.",
  },
  {
    id: "henji_anima_anime",
    name: "Anima 1.2 Turbo",
    category: "generate",
    badgeZh: "生成 · 8 步蒸馏",
    badgeEn: "Generate · 8-Step Distilled",
    descZh: "二次元与插画风格专用蒸馏工作流，构图与光影可控。",
    descEn: "Distilled anime & illustration pipeline with crisp linework and depth control.",
  },
  {
    id: "henji_ideogram46_dual",
    name: "Ideogram 4.6",
    category: "edit",
    badgeZh: "生成 / 编辑 · INT8",
    badgeEn: "Gen & Edit · INT8",
    descZh: "海报排版与精准文字渲染双模式工作流，直出可用设计稿。",
    descEn: "Dual generation & editing workflow with accurate typography and graphic layout.",
  },
  {
    id: "henji_qwen21_edit",
    name: "Qwen Image 2.1 Turbo",
    category: "edit",
    badgeZh: "生成 / 编辑 · 8 步缓存",
    badgeEn: "Gen & Edit · 8-Step Cached",
    descZh: "中文指令理解极强的局部编辑与多图融合主力工作流。",
    descEn: "High-adherence multi-reference editing and generation with strong Chinese understanding.",
  },
  {
    id: "henji_qwen_layered",
    name: "Qwen Image Layered",
    category: "utility",
    badgeZh: "拆层 · FP8 · 8 步",
    badgeEn: "Layer Split · FP8",
    descZh: "单张合成图自动拆解为多张透明 PNG 图层并按图层栈回填 PS。",
    descEn: "Decomposes a flat artwork into ordered transparent PNG layers right back into PS.",
  },
  {
    id: "henji_moss_image",
    name: "MOSS Image",
    category: "generate",
    badgeZh: "生成 / 编辑 · INT8+W4A8",
    badgeEn: "Gen & Edit · INT8+W4A8",
    descZh: "混合低比特量化方案，显存友好且保留细腻纹理。",
    descEn: "VRAM-friendly INT8+W4A8 hybrid quantization preserving fine surface detail.",
  },
  {
    id: "henji_minimax_h3_image",
    name: "MiniMax H3 Image",
    category: "edit",
    badgeZh: "生成 / 编辑 · W4A8 · 6 步",
    badgeEn: "Gen & Edit · W4A8 · 6 Steps",
    descZh: "6 步高分辨率出图与角色一致性局部改图工作流。",
    descEn: "6-step high-resolution synthesis and consistent subject editing.",
  },
  {
    id: "henji_z_image_turbo",
    name: "Z-Image Turbo",
    category: "generate",
    badgeZh: "生成 · INT8 · 轻量",
    badgeEn: "Generate · Lightweight INT8",
    descZh: "轻量高速日常出图方案，中低显存显卡也能秒级出稿。",
    descEn: "Fast lightweight generation tailored for everyday mainstream GPUs.",
  },
  {
    id: "henji_ming_image_02_design",
    name: "Ming Image 0.2 Design",
    category: "edit",
    badgeZh: "设计 / 编辑 · 12 步",
    badgeEn: "Design & Edit · 12 Steps",
    descZh: "专为平面视觉、电商主图与品牌视觉编辑调优。",
    descEn: "Tuned for commercial graphic design, visual layout, and clean edits.",
  },
  {
    id: "henji_qwen21_bg_removal",
    name: "Qwen Image 2.1 Background Removal",
    category: "utility",
    badgeZh: "抠图 · 零额外下载",
    badgeEn: "Matting · Zero Extra Weights",
    descZh: "复用 Qwen 2.1 权重实现发丝级透明抠图，自动输出 RGBA 透明图层。",
    descEn: "Reuses Qwen 2.1 weights for clean RGBA alpha cutout without extra downloads.",
  },
  {
    id: "henji_z_image_turbo_upscaler",
    name: "Z-Image Turbo 2K Upscaler",
    category: "utility",
    badgeZh: "放大 · 仅加 64 MB",
    badgeEn: "Upscale · +64 MB Only",
    descZh: "在 Z-Image 基础上仅追加轻量 LoRA 实现 2K 细节重绘放大。",
    descEn: "Adds a 64 MB module onto Z-Image for sharp 2K detail-preserving upscaling.",
  },
];

export const COMFY_NODES: readonly ComfyNodeItem[] = [
  {
    id: "HenjiccLayerInput",
    group: "bridge",
    nameZh: "PS 图层输入",
    nameEn: "PS Layer Input",
    descZh: "接收 Photoshop 选区画布、遮罩或指定图层并保留完整透明通道，脱离 PS 也可独立预览。",
    descEn: "Receives active canvas, selection mask, or named Photoshop layers with full alpha; works standalone too.",
  },
  {
    id: "HenjiccOutput",
    group: "bridge",
    nameZh: "PS 输出回传",
    nameEn: "PS Bridge Output",
    descZh: "声明回传语义（编辑回填、独立图层、透明抠图、选区/蒙版、多层图层栈或 SVG 矢量），零损直传回 PS。",
    descEn: "Declares output placement semantics (edit fill, RGBA cutout, mask, layer stack, or SVG) directly into PS.",
  },
  {
    id: "HenjiccSuperLoader",
    group: "media",
    nameZh: "超级输入",
    nameEn: "Super Loader",
    descZh: "单面板聚合图片、视频、音频、提示词与预设尺寸；输入 @ 稳定引用素材，自动识别下游模型编译引用语法。",
    descEn: "Unified panel for images, video, audio, prompts & size presets with @-stable references and downstream model detection.",
  },
  {
    id: "HenjiccQwenReferenceList",
    group: "media",
    nameZh: "参考图处理",
    nameEn: "Reference Image List",
    descZh: "按每张图独立比例与百万像素预算缩放，保留 RGBA、独立尺寸与顺序，自动识别文生图/图生图分支。",
    descEn: "Per-image aspect & megapixel budgeting while preserving RGBA, individual sizes, and exact order.",
  },
  {
    id: "HenjiccImageListToSlots",
    group: "media",
    nameZh: "图片组分配（16 槽）",
    nameEn: "Image List to 16 Slots",
    descZh: "将 IMAGE 列表或 batch 展开为 16 个独立接口连接编码器参考槽，避免意外逐图批处理。",
    descEn: "Splits an IMAGE list or batch into 16 independent reference slots for multi-image encoders.",
  },
  {
    id: "HenjiccResolutionBoard",
    group: "media",
    nameZh: "尺寸画板",
    nameEn: "Resolution Board",
    descZh: "可视化画板控制输出宽高、参考图比例同步、横竖交换、对齐倍数以及显存+内存安全像素护栏。",
    descEn: "Interactive canvas for output dimensions, reference aspect sync, alignment multiples, and VRAM-safe pixel limits.",
  },
  {
    id: "HenjiccVisualPrompt",
    group: "prompt",
    nameZh: "Qwen3-VL 提示词优化助手",
    nameEn: "Qwen3-VL Visual Prompt",
    descZh: "复用宿主完整 Qwen3-VL 视觉语言模型理解原图与视频抽帧拼图，本地整理描述与润色提示词。",
    descEn: "Uses local Qwen3-VL to inspect images or sampled video contact sheets and refine prompts locally.",
  },
  {
    id: "HenjiccOmniPrompt",
    group: "prompt",
    nameZh: "Qwen2.5-Omni 多模态助手",
    nameEn: "Qwen2.5-Omni Multimodal",
    descZh: "加载本地 Qwen2.5-Omni-3B / 7B 联合理解图片、视频与音轨，生成细腻多模态描述。",
    descEn: "Runs local Qwen2.5-Omni-3B / 7B for joint image, video, and audio understanding.",
  },
  {
    id: "HenjiccMiniMaxMedia",
    group: "video_audio",
    nameZh: "MiniMax H3 素材适配",
    nameEn: "MiniMax H3 Media Adapter",
    descZh: "为原生 H3 参考生视频与首尾帧任务整理图片、视频和音频条件输入。",
    descEn: "Prepares multi-modal reference and first/last-frame conditions for native MiniMax H3 video nodes.",
  },
  {
    id: "HenjiccH3RoleInputs",
    group: "video_audio",
    nameZh: "MiniMax H3 角色替换素材",
    nameEn: "MiniMax H3 Role Inputs",
    descZh: "统一准备角色参考图、源视频时序与对齐模型帧网格。",
    descEn: "Aligns character reference images, source video timing, and native 17k+5 frame grids.",
  },
  {
    id: "HenjiccH3VideoOutput",
    group: "video_audio",
    nameZh: "MiniMax H3 成片时序",
    nameEn: "MiniMax H3 Video Output",
    descZh: "按原生 24 fps 同步裁切生成画面与音轨，直接输出标准 VIDEO。",
    descEn: "Synchronously trims video frames and audio tracks at native 24 fps into standard VIDEO output.",
  },
  {
    id: "HenjiccAudioMix",
    group: "video_audio",
    nameZh: "人声与伴奏混音",
    nameEn: "Vocal & Accompaniment Mix",
    descZh: "独立调节双路增益、人声时间偏移与峰值控制，按伴奏长度合成标准 AUDIO。",
    descEn: "Balances vocal & accompaniment gain, time offset, and peak limiting into standard ComfyUI AUDIO.",
  },
];

export const FAQ_ITEMS: readonly FaqItem[] = [
  {
    qZh: "痕迹 AI（Photoshop 版）和 ComfyUI-Henjicc 是免费开源的吗？",
    aZh: "完全免费开源。Photoshop 插件与桌面一键安装器采用 GPL-3.0 协议，ComfyUI-Henjicc 自定义节点采用 MIT 协议。无会员订阅、无点数加价，可直连你自己的云端 API Key 或本机 ComfyUI 显卡算力。",
    qEn: "Are Henji AI for Photoshop and ComfyUI-Henjicc free and open source?",
    aEn: "Yes. The Photoshop UXP plugin and desktop installer are licensed under GPL-3.0, and ComfyUI-Henjicc is licensed under MIT. There are no subscriptions or credit markups—bring your own API keys or local ComfyUI GPU.",
  },
  {
    qZh: "支持哪些版本的 Photoshop 和系统？",
    aZh: "要求 Adobe Photoshop 26.0.0 及以上版本（使用 UXP Manifest v5 与本地 WebView 渲染）。Windows 10/11（x64 / ARM64）推荐使用桌面一键安装器（兼容官方安装版与绿色便携版）；macOS 用户可直接下载 .ccx 通过 Creative Cloud 双击安装。",
    qEn: "Which Photoshop versions and operating systems are supported?",
    aEn: "Requires Adobe Photoshop 26.0.0 or newer (UXP Manifest v5 with local WebView). Windows 10/11 (x64 & ARM64) users can use the one-click desktop installer (including portable builds); macOS users can install the universal .ccx via Creative Cloud.",
  },
  {
    qZh: "没有高配显卡、不安装 ComfyUI 也能用吗？",
    aZh: "完全可以。插件内置多云端生图、局部编辑、消除、超分放大、拆层与流式提示词润色渠道，填入服务商 API Key 即可直接在 Photoshop 内开工；未来有本机或局域网 ComfyUI 时随时开启本地联动即可。",
    qEn: "Can I use it without a dedicated GPU or ComfyUI?",
    aEn: "Absolutely. The plugin works out of the box with multiple cloud image and prompt-polish providers using your own API keys. You can enable local or LAN ComfyUI workflows whenever you want zero-cost local generation.",
  },
  {
    qZh: "ComfyUI-Henjicc 可以脱离 Photoshop 单独使用吗？",
    aZh: "完全可以。ComfyUI-Henjicc 是一套独立的 ComfyUI V3 节点包，涵盖多媒体超级输入、本地资源库与原生 LoadImage 增强、16 槽参考图分配、尺寸画板、本地视觉/多模态提示词助手及 MiniMax H3 音画辅助；所有 PS 桥接节点在脱离 PS 时也能独立运行预览。",
    qEn: "Can ComfyUI-Henjicc be used standalone without Photoshop?",
    aEn: "Yes. ComfyUI-Henjicc is a full-featured ComfyUI V3 pack featuring Super Loader, Local Media Library & LoadImage enhancement, 16-slot reference routing, Resolution Board, local Qwen3-VL/Omni prompt assistants, and MiniMax H3 helpers—and its PS bridge nodes preview cleanly standalone.",
  },
  {
    qZh: "桌面安装器会改动我原有的 ComfyUI 环境或重复下载模型吗？",
    aZh: "绝不会。安装器仅管理 custom_nodes/ComfyUI-Henjicc 单个目录（发现 .git 开发仓自动保护不覆盖），不触碰 PyTorch、ComfyUI 内核和其他自定义节点；模型管家支持通过 extra_model_paths.yaml 零拷贝挂载你已有的权重盘并自动模糊匹配复用。",
    qEn: "Will the desktop installer break my existing ComfyUI setup or duplicate models?",
    aEn: "No. It only manages custom_nodes/ComfyUI-Henjicc (protecting .git clones by default) and never touches PyTorch, ComfyUI core, or other custom nodes. It also mounts existing model directories zero-copy via extra_model_paths.yaml with smart fuzzy weight matching.",
  },
  {
    qZh: "API Key、画布内容和软件更新检测安全吗？",
    aZh: "所有 API Key 与远程 ComfyUI 鉴权 Token 仅存于 Photoshop UXP 加密存储（secureStorage），请求从本机直连你选择的服务商或本地 ComfyUI，不经任何中转服务器。软件与节点更新检测全部采用内置 Ed25519 公钥验签与 SHA-256 完整性校验。",
    qEn: "How are API keys, artwork, and software updates secured?",
    aEn: "All API keys and remote ComfyUI tokens are stored strictly in UXP secureStorage, and requests go directly from your machine to your chosen provider or local ComfyUI. Update manifests are signed with Ed25519 and binaries are verified with SHA-256 before execution.",
  },
];

export function pickText(locale: SiteLocale, zh: string, en: string): string {
  return locale === "zh" ? zh : en;
}
