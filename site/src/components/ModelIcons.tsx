import { useEffect, useState } from "react";
import { getModelIconSvg, getProviderIconSvg } from "@henjicc/ai-sdk/icons";
import { prefersReducedMotion } from "../lib/motion";

/** 只列插件里能选到的图像模型所属品牌。 */
const MODEL_BRANDS = [
  "comfyui", "openai", "gemini", "doubao", "qwen", "flux", "midjourney", "kling",
  "hunyuan", "grok", "ideogram", "krea", "microsoft", "recraft", "meta", "topaz",
] as const;
export type ModelBrand = (typeof MODEL_BRANDS)[number];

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

/** 标题里的模型图标：换模型时旧图标上浮淡出，中途带过另一个模型，再柔和地落到当前这一个。 */
export function ModelReel({ brand }: { brand: ModelBrand }) {
  const [icons, setIcons] = useState<{ run: number; last?: ModelBrand; passing?: ModelBrand; now: ModelBrand }>({ run: 0, now: brand });

  useEffect(() => {
    setIcons((prev) => {
      if (prev.now === brand || prefersReducedMotion()) return { run: prev.run, now: brand };
      const others = MODEL_BRANDS.filter((id) => id !== brand && id !== prev.now);
      return { run: prev.run + 1, last: prev.now, passing: others[(prev.run * 5 + 4) % others.length], now: brand };
    });
  }, [brand]);

  return (
    <span className="reel" key={icons.run}>
      {icons.last && <Icon id={icons.last} className="is-last" />}
      {icons.passing && <Icon id={icons.passing} className="is-passing" />}
      <Icon id={icons.now} className={icons.last && "is-now"} />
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
