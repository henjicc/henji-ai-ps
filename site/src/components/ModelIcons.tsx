import { useEffect, useRef, useState } from "react";
import { getModelIconSvg, getProviderIconSvg } from "@henjicc/ai-sdk/icons";
import { prefersReducedMotion } from "../lib/motion";

/** 只列插件里能选到的图像模型所属品牌。 */
const MODEL_BRANDS = [
  "comfyui", "openai", "gemini", "doubao", "qwen", "flux", "midjourney", "kling",
  "hunyuan", "grok", "ideogram", "krea", "microsoft", "recraft", "meta", "topaz",
] as const;
export type ModelBrand = (typeof MODEL_BRANDS)[number];

const SPIN_ICONS = 11;

function brandSvg(id: ModelBrand): string {
  const options = { theme: "dark", idPrefix: `mi-${id}-` } as const;
  return (id === "comfyui" ? getProviderIconSvg(id, options) : getModelIconSvg(id, options)) ?? "";
}

/** 图形只挂一份，标题和图标排都用 <use> 引用。 */
export function ModelIconDefs() {
  return (
    <svg className="scene-defs" width="0" height="0" aria-hidden="true">
      <defs>
        {MODEL_BRANDS.map((id) => (
          <symbol key={id} id={`mi-${id}`} viewBox="0 0 24 24" dangerouslySetInnerHTML={{ __html: brandSvg(id) }} />
        ))}
      </defs>
    </svg>
  );
}

function Icon({ id, className }: { id: ModelBrand; className?: string }) {
  return <svg className={className} viewBox="0 0 24 24" aria-hidden="true"><use href={`#mi-${id}`} /></svg>;
}

/** 标题里的模型图标：换模型时快速滚过其他模型，停在当前这一个。 */
export function ModelReel({ brand }: { brand: ModelBrand }) {
  const cursor = useRef(0);
  const [strip, setStrip] = useState<{ run: number; icons: readonly ModelBrand[] }>({ run: 0, icons: [brand] });

  useEffect(() => {
    if (prefersReducedMotion()) {
      setStrip({ run: 0, icons: [brand] });
      return;
    }
    const others = MODEL_BRANDS.filter((id) => id !== brand);
    const passing = Array.from({ length: SPIN_ICONS }, (_, i) => others[(cursor.current + i) % others.length]);
    cursor.current += SPIN_ICONS;
    setStrip((prev) => ({ run: prev.run + 1, icons: [prev.icons[prev.icons.length - 1], ...passing, brand] }));
  }, [brand]);

  return (
    <span className="reel">
      <span key={strip.run} style={{ ["--stops" as string]: strip.icons.length - 1 }}>
        {strip.icons.map((id, i) => <Icon key={i} id={id} />)}
      </span>
    </span>
  );
}

/** 下载按钮右侧的一排模型图标，点亮当前演示用的那个。 */
export function ModelRow({ brand, label }: { brand: ModelBrand; label: string }) {
  return (
    <div className="brands" role="img" aria-label={label}>
      {MODEL_BRANDS.map((id) => <Icon key={id} id={id} className={id === brand ? "is-on" : undefined} />)}
    </div>
  );
}
