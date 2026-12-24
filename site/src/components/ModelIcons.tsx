import { useEffect, useState } from "react";
import { getModelIconSvg, getProviderIconSvg } from "@henjicc/ai-sdk/icons";
import { prefersReducedMotion } from "../lib/motion";

/** 只列插件里能选到的图像模型和修图模型，不放大语言模型的标志。 */
const MODEL_BRANDS = [
  "comfyui", "openai", "nanobanana", "seedream", "qwen", "flux", "midjourney",
  "kling", "ideogram", "krea", "recraft", "bria", "topaz",
] as const;
export type ModelBrand = (typeof MODEL_BRANDS)[number];

/** SDK 只有 Gemini 和豆包的标志，这两个改用图像模型自己的（Seedream 用字节跳动）；源自 LobeHub Icons，MIT。 */
const EXTRA_ICONS: Partial<Record<ModelBrand, string>> = {
  nanobanana: `<g transform="translate(1.8 1.8) scale(0.85)"><path d="M1.5 19.824c0-.548.444-.992.991-.992h.744a.991.991 0 010 1.983H2.49a.991.991 0 01-.991-.991z" fill="#F3AD61"></path><path d="M14.837 13.5h7.076c.522 0 .784-.657.413-1.044l-1.634-1.704a3.183 3.183 0 00-4.636 0l-1.633 1.704c-.37.385-.107 1.044.414 1.044zM3.587 13.5h7.076c.521 0 .784-.659.414-1.044l-1.635-1.704a3.183 3.183 0 00-4.636 0l-1.633 1.704c-.37.385-.107 1.044.414 1.044z" fill="#F9C23C"></path><path d="M12.525 1.521c3.69-.53 5.97 8.923 4.309 12.744-1.662 3.82-5.248 4.657-9.053 6.152a3.49 3.49 0 01-1.279.244c-1.443 0-2.227 1.187-2.774-.282-.707-1.9.22-4.031 2.069-4.757 2.014-.79 3.084-2.308 3.89-4.364.82-2.096.877-2.956.873-5.241-.003-1.827-.123-4.195 1.965-4.496z" fill="#FEEFC2"></path><path d="M16.834 14.264l-7.095-3.257c-.815 1.873-2.29 3.308-4.156 4.043-2.16.848-3.605 3.171-2.422 5.54 2.364 4.727 13.673-.05 13.673-6.325z" fill="#FCD53F"></path><path clip-rule="evenodd" d="M13.68 12.362c.296.094.46.41.365.707-1.486 4.65-5.818 6.798-9.689 6.997a.562.562 0 11-.057-1.124c3.553-.182 7.372-2.138 8.674-6.216a.562.562 0 01.707-.364z" fill="#F9C23C" fill-rule="evenodd"></path><path d="M17.43 19.85l-7.648-8.835h6.753c1.595.08 2.846 1.433 2.846 3.073v5.664c0 .997-.898 1.302-1.95.098z" fill="#FFF478"></path></g>`,
  seedream: `<g transform="translate(2.4 2.4) scale(0.8)"><path d="M14.944 18.587l-1.704-.445V10.01l1.824-.462c1-.254 1.84-.461 1.88-.453.032 0 .056 2.235.056 4.972v4.973l-.176-.008c-.104 0-.952-.207-1.88-.446z" fill="#00C8D2" fill-rule="nonzero"></path><path d="M7 16.542c0-2.736.024-4.98.064-4.98.032-.008.872.2 1.88.454l1.816.461-.016 4.05-.024 4.049-1.632.422c-.896.23-1.736.445-1.856.469L7 21.523v-4.98z" fill="#3C8CFF" fill-rule="nonzero"></path><path d="M19.24 12.477c0-9.03.008-9.515.144-9.475.072.024.784.207 1.576.406.792.207 1.576.405 1.744.445l.296.08-.016 8.56-.024 8.568-1.624.414c-.888.23-1.728.437-1.856.47l-.24.055v-9.523z" fill="#78E6DC" fill-rule="nonzero"></path><path d="M1 12.509c0-4.678.024-8.505.064-8.505.032 0 .872.207 1.872.454l1.824.461v7.582c0 4.16-.016 7.574-.032 7.574-.024 0-.872.215-1.88.47L1 21.013v-8.505z" fill="#325AB4"></path></g>`,
};

function brandSvg(id: ModelBrand): string {
  const extra = EXTRA_ICONS[id];
  if (extra) return extra;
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
