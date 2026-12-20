import type { SiteLocale } from "../i18n/locale";

export interface CloudProviderBadge {
  id: string;
  nameZh: string;
  nameEn: string;
}

export interface WorkflowItem {
  id: string;
  name: string;
  category: "generate" | "edit" | "utility";
  specZh: string;
  specEn: string;
  summaryZh: string;
  summaryEn: string;
}

export interface ComfyNodeItem {
  id: string;
  group: "bridge" | "media" | "prompt" | "video_audio";
  nameZh: string;
  nameEn: string;
  summaryZh: string;
  summaryEn: string;
}

export interface FaqItem {
  qZh: string;
  aZh: string;
  qEn: string;
  aEn: string;
}

export const CLOUD_PROVIDERS: readonly CloudProviderBadge[] = [
  { id: "gemini", nameZh: "Google", nameEn: "Google" },
  { id: "openai", nameZh: "OpenAI", nameEn: "OpenAI" },
  { id: "bailian", nameZh: "阿里云百炼", nameEn: "Bailian" },
  { id: "volcengine", nameZh: "火山引擎", nameEn: "Volcengine" },
  { id: "fal", nameZh: "fal.ai", nameEn: "fal.ai" },
  { id: "apimart", nameZh: "APIMart", nameEn: "APIMart" },
  { id: "kie", nameZh: "KIE", nameEn: "KIE" },
  { id: "grsai", nameZh: "Grsai", nameEn: "Grsai" },
  { id: "modelscope", nameZh: "魔搭", nameEn: "ModelScope" },
];

export const BUNDLED_WORKFLOWS: readonly WorkflowItem[] = [
  {
    id: "henji_krea2_aesthetic",
    name: "Krea 2 Turbo",
    category: "generate",
    specZh: "INT8 · 8 步",
    specEn: "INT8 · 8 Steps",
    summaryZh: "写实与摄影美学主模型",
    summaryEn: "Photorealistic aesthetic synthesis",
  },
  {
    id: "henji_anima_anime",
    name: "Anima 1.2 Turbo",
    category: "generate",
    specZh: "8 步蒸馏",
    specEn: "8-Step Distilled",
    summaryZh: "插画与二次元光影构图",
    summaryEn: "Anime & illustration pipeline",
  },
  {
    id: "henji_ideogram46_dual",
    name: "Ideogram 4.6",
    category: "edit",
    specZh: "生图 / 编辑",
    specEn: "Gen & Edit",
    summaryZh: "海报排版与精准文字渲染",
    summaryEn: "Poster layout & crisp typography",
  },
  {
    id: "henji_qwen21_edit",
    name: "Qwen Image 2.1 Turbo",
    category: "edit",
    specZh: "8 步缓存",
    specEn: "8-Step Cached",
    summaryZh: "中文局部改图与多图融合",
    summaryEn: "Chinese-native editing & multi-ref",
  },
  {
    id: "henji_qwen_layered",
    name: "Qwen Image Layered",
    category: "utility",
    specZh: "FP8 拆层",
    specEn: "FP8 Split",
    summaryZh: "单图拆解为透明图层栈",
    summaryEn: "Decompose into transparent layers",
  },
  {
    id: "henji_moss_image",
    name: "MOSS Image",
    category: "generate",
    specZh: "INT8 + W4A8",
    specEn: "INT8 + W4A8",
    summaryZh: "低显存混合量化细腻出图",
    summaryEn: "VRAM-friendly hybrid quantization",
  },
  {
    id: "henji_minimax_h3_image",
    name: "MiniMax H3 Image",
    category: "edit",
    specZh: "W4A8 · 6 步",
    specEn: "W4A8 · 6 Steps",
    summaryZh: "6 步高分辨率角色一致编辑",
    summaryEn: "6-step consistent subject editing",
  },
  {
    id: "henji_z_image_turbo",
    name: "Z-Image Turbo",
    category: "generate",
    specZh: "轻量 INT8",
    specEn: "Light INT8",
    summaryZh: "中低显存秒级日常出稿",
    summaryEn: "Fast generation for mainstream GPUs",
  },
  {
    id: "henji_ming_image_02_design",
    name: "Ming Image 0.2 Design",
    category: "edit",
    specZh: "设计 · 12 步",
    specEn: "Design · 12 Steps",
    summaryZh: "电商主图与平面视觉调优",
    summaryEn: "Commercial graphic & layout editing",
  },
  {
    id: "henji_qwen21_bg_removal",
    name: "Qwen 2.1 Background Removal",
    category: "utility",
    specZh: "零额外权重",
    specEn: "Zero Extra Weights",
    summaryZh: "复用权重直出 RGBA 透明抠图",
    summaryEn: "Hair-level RGBA cutout reusing Qwen",
  },
  {
    id: "henji_z_image_turbo_upscaler",
    name: "Z-Image Turbo 2K Upscaler",
    category: "utility",
    specZh: "+64 MB",
    specEn: "+64 MB",
    summaryZh: "轻量模块实现 2K 细节重绘放大",
    summaryEn: "Sharp 2K detail-preserving upscaling",
  },
];

export const COMFY_NODES: readonly ComfyNodeItem[] = [
  {
    id: "HenjiccLayerInput",
    group: "bridge",
    nameZh: "PS 图层输入",
    nameEn: "PS Layer Input",
    summaryZh: "接收选区、遮罩或指定图层并保留透明通道",
    summaryEn: "Receives selection, mask, or named PS layers with alpha",
  },
  {
    id: "HenjiccOutput",
    group: "bridge",
    nameZh: "PS 输出回传",
    nameEn: "PS Bridge Output",
    summaryZh: "回传编辑图层、RGBA 抠图、多层栈、蒙版或 SVG",
    summaryEn: "Returns edit fills, RGBA cutouts, layer stacks, masks, or SVG",
  },
  {
    id: "HenjiccSuperLoader",
    group: "media",
    nameZh: "超级输入",
    nameEn: "Super Loader",
    summaryZh: "聚合图文音视频、提示词与预设，支持 @ 稳定引用",
    summaryEn: "Unified media, prompt & preset node with @-references",
  },
  {
    id: "HenjiccQwenReferenceList",
    group: "media",
    nameZh: "参考图处理",
    nameEn: "Reference Image List",
    summaryZh: "按独立比例与像素预算缩放多参考图并保留 RGBA",
    summaryEn: "Per-image aspect & megapixel budgeting with RGBA intact",
  },
  {
    id: "HenjiccImageListToSlots",
    group: "media",
    nameZh: "图片组分配（16 槽）",
    nameEn: "Image List to 16 Slots",
    summaryZh: "展开 IMAGE 列表为 16 个独立编码器参考槽",
    summaryEn: "Splits IMAGE lists into 16 independent reference slots",
  },
  {
    id: "HenjiccResolutionBoard",
    group: "media",
    nameZh: "尺寸画板",
    nameEn: "Resolution Board",
    summaryZh: "同步 PS 比例与 1K–4K 档位，带显存安全护栏",
    summaryEn: "Syncs PS aspect & K-tier resolution with VRAM guardrails",
  },
  {
    id: "HenjiccVisualPrompt",
    group: "prompt",
    nameZh: "Qwen3-VL 提示词助手",
    nameEn: "Qwen3-VL Visual Prompt",
    summaryZh: "本地视觉语言模型看图/看视频润色提示词",
    summaryEn: "Local Qwen3-VL image & video prompt refinement",
  },
  {
    id: "HenjiccOmniPrompt",
    group: "prompt",
    nameZh: "Qwen2.5-Omni 多模态助手",
    nameEn: "Qwen2.5-Omni Multimodal",
    summaryZh: "联合理解图像、视频与音轨生成细腻描述",
    summaryEn: "Local joint image, video, and audio understanding",
  },
  {
    id: "HenjiccMiniMaxMedia",
    group: "video_audio",
    nameZh: "MiniMax H3 素材适配",
    nameEn: "MiniMax H3 Media Adapter",
    summaryZh: "整理 H3 参考生视频与首尾帧多模态条件",
    summaryEn: "Prepares multi-modal conditions for MiniMax H3 video",
  },
  {
    id: "HenjiccH3RoleInputs",
    group: "video_audio",
    nameZh: "MiniMax H3 角色替换",
    nameEn: "MiniMax H3 Role Inputs",
    summaryZh: "对齐角色参考图、源视频时序与帧网格",
    summaryEn: "Aligns character references and native frame grids",
  },
  {
    id: "HenjiccH3VideoOutput",
    group: "video_audio",
    nameZh: "MiniMax H3 成片时序",
    nameEn: "MiniMax H3 Video Output",
    summaryZh: "按 24 fps 同步裁切画面与音轨输出 VIDEO",
    summaryEn: "Trims video frames and audio at 24 fps into VIDEO",
  },
  {
    id: "HenjiccAudioMix",
    group: "video_audio",
    nameZh: "人声与伴奏混音",
    nameEn: "Vocal & Accompaniment Mix",
    summaryZh: "双路增益、时间偏移与峰值限制输出 AUDIO",
    summaryEn: "Balances vocal & backing gain with peak limiting",
  },
];

export const FAQ_ITEMS: readonly FaqItem[] = [
  {
    qZh: "支持哪些版本的 Photoshop 和系统？",
    aZh: "要求 Adobe Photoshop 26.0.0 及以上（UXP 5）。Windows 10/11（x64 / ARM64）推荐使用 Windows 桌面安装器（支持原地自动更新，兼容正版与绿色便携版 Photoshop），macOS 双击 .ccx 通过 Creative Cloud 安装。",
    qEn: "Which Photoshop versions and operating systems are supported?",
    aEn: "Requires Adobe Photoshop 26.0.0+ (UXP 5). Windows 10/11 (x64 & ARM64) users can use the Windows desktop installer (with in-place auto-update; supports official & portable Photoshop), while macOS users double-click the .ccx package.",
  },
  {
    qZh: "没有独立显卡、不装 ComfyUI 也能用吗？",
    aZh: "可以。插件直连多家云端生图、局部编辑与提示词润色服务商，填入自己的 API Key 即可在 Photoshop 内使用；本地 ComfyUI 为可选免费扩展。",
    qEn: "Can I use it without a dedicated GPU or ComfyUI?",
    aEn: "Yes. Connect your own API keys for cloud image generation, inpainting, and streaming prompt polish right away. Local ComfyUI is completely optional.",
  },
  {
    qZh: "安装器会改动我现有的 ComfyUI 环境或重复下载模型吗？",
    aZh: "不会。安装器仅管理 custom_nodes/ComfyUI-Henjicc（自动保护 .git 仓），绝不改动 PyTorch 或其他插件；支持通过 extra_model_paths.yaml 零拷贝复用你已有的模型目录。",
    qEn: "Will the installer alter my ComfyUI setup or duplicate models?",
    aEn: "No. It only manages custom_nodes/ComfyUI-Henjicc (protecting .git clones) and never modifies PyTorch or other nodes. Existing weights are mounted zero-copy via extra_model_paths.yaml.",
  },
  {
    qZh: "API Key 与更新包如何保障安全？",
    aZh: "密钥仅存于 Photoshop UXP 加密存储（secureStorage），请求直连你选择的服务商或本机 ComfyUI，不经作者中转；更新清单采用 Ed25519 公钥验签，安装包附带 SHA-256 校验。",
    qEn: "How are API keys and updates secured?",
    aEn: "API keys live strictly in UXP secureStorage with direct requests to your chosen provider or local ComfyUI. Updates are verified with Ed25519 signed manifests and SHA-256 checksums.",
  },
];

export function pickText(locale: SiteLocale, zh: string, en: string): string {
  return locale === "zh" ? zh : en;
}
