import { useEffect, useState } from "react";
import { getModelIconSvg, getProviderIconSvg } from "@henjicc/ai-sdk/icons";
import { prefersReducedMotion } from "../lib/motion";

/** 只列插件里能选到的图像模型和修图模型，不放大语言模型的标志。 */
const MODEL_BRANDS = [
  "comfyui", "openai", "nanobanana", "seedream", "qwen", "flux", "midjourney",
  "kling", "ideogram", "krea", "recraft", "bria", "topaz",
] as const;
export type ModelBrand = (typeof MODEL_BRANDS)[number];

/** 覆盖 SDK 图标：香蕉源自 LobeHub Icons（MIT）；Seedream 用豆包头像，按官方图标重绘为矢量。 */
const EXTRA_ICONS: Partial<Record<ModelBrand, string>> = {
  nanobanana: `<g transform="translate(1.8 1.8) scale(0.85)"><path d="M1.5 19.824c0-.548.444-.992.991-.992h.744a.991.991 0 010 1.983H2.49a.991.991 0 01-.991-.991z" fill="#F3AD61"></path><path d="M14.837 13.5h7.076c.522 0 .784-.657.413-1.044l-1.634-1.704a3.183 3.183 0 00-4.636 0l-1.633 1.704c-.37.385-.107 1.044.414 1.044zM3.587 13.5h7.076c.521 0 .784-.659.414-1.044l-1.635-1.704a3.183 3.183 0 00-4.636 0l-1.633 1.704c-.37.385-.107 1.044.414 1.044z" fill="#F9C23C"></path><path d="M12.525 1.521c3.69-.53 5.97 8.923 4.309 12.744-1.662 3.82-5.248 4.657-9.053 6.152a3.49 3.49 0 01-1.279.244c-1.443 0-2.227 1.187-2.774-.282-.707-1.9.22-4.031 2.069-4.757 2.014-.79 3.084-2.308 3.89-4.364.82-2.096.877-2.956.873-5.241-.003-1.827-.123-4.195 1.965-4.496z" fill="#FEEFC2"></path><path d="M16.834 14.264l-7.095-3.257c-.815 1.873-2.29 3.308-4.156 4.043-2.16.848-3.605 3.171-2.422 5.54 2.364 4.727 13.673-.05 13.673-6.325z" fill="#FCD53F"></path><path clip-rule="evenodd" d="M13.68 12.362c.296.094.46.41.365.707-1.486 4.65-5.818 6.798-9.689 6.997a.562.562 0 11-.057-1.124c3.553-.182 7.372-2.138 8.674-6.216a.562.562 0 01.707-.364z" fill="#F9C23C" fill-rule="evenodd"></path><path d="M17.43 19.85l-7.648-8.835h6.753c1.595.08 2.846 1.433 2.846 3.073v5.664c0 .997-.898 1.302-1.95.098z" fill="#FFF478"></path></g>`,
  seedream: `<g transform="translate(0.02 0.49) scale(0.0468)"><defs><clipPath id="mi-seedream-c"><circle cx="256" cy="256" r="211"/></clipPath><linearGradient id="mi-seedream-h" x1="120" y1="60" x2="380" y2="340" gradientUnits="userSpaceOnUse"><stop stop-color="#5a463e"/><stop offset=".5" stop-color="#46352f"/><stop offset="1" stop-color="#33251f"/></linearGradient><linearGradient id="mi-seedream-s" x1="250" y1="110" x2="290" y2="345" gradientUnits="userSpaceOnUse"><stop stop-color="#fbdccf"/><stop offset=".65" stop-color="#fbd6c8"/><stop offset="1" stop-color="#f3bba9"/></linearGradient><radialGradient id="mi-seedream-b"><stop stop-color="#f58f86" stop-opacity=".6"/><stop offset="1" stop-color="#f58f86" stop-opacity="0"/></radialGradient></defs><circle cx="256" cy="256" r="211" fill="#c9e2ff"/><g clip-path="url(#mi-seedream-c)"><path fill="#26262a" d="M118 440C140 408 172 396 206 388L310 388C346 394 372 400 388 424L400 480H110z"/><path fill="#f3bfae" d="M222 325H288C287 352 292 374 312 392C318 418 296 440 262 441C226 442 198 420 199 392C218 376 224 352 222 325z"/><path fill="#e6a592" d="M223 336C244 346 268 347 288 340L289 354C268 366 240 364 222 350z"/><path fill="none" stroke="#3a3a40" stroke-width="7" d="M197 390C198 424 226 444 262 443C298 442 320 420 313 392"/><circle cx="274" cy="459" r="8" fill="#c9ccd2"/></g><path fill="#30231e" d="M150 180H230L240 338C212 338 190 336 160 334z"/><path fill="#3a2b26" d="M330 268L370 262C364 292 362 322 364 347C340 348 314 346 292 341z"/><path fill="#f6c4b3" d="M372 232C392 222 411 232 412 252C413 274 394 288 366 284z"/><path fill="#e9a896" d="M378 246C390 240 401 246 400 256C399 267 388 273 376 272z"/><path fill="url(#mi-seedream-s)" d="M172 190C186 140 236 104 300 104C356 104 390 146 390 200C390 256 366 304 326 328C298 345 262 347 236 334C196 314 164 268 168 214z"/><circle cx="206" cy="262" r="33" fill="url(#mi-seedream-b)"/><circle cx="350" cy="266" r="31" fill="url(#mi-seedream-b)"/><path fill="url(#mi-seedream-h)" d="M302 46C284 28 256 22 226 28C168 38 126 78 112 140C100 196 112 262 110 331C130 338 152 342 173 343C174 322 172 304 171 288C164 252 164 218 176 190C196 146 246 126 302 108C346 118 374 150 382 196C384 212 384 224 383 236C388 232 392 230 395 228C402 184 402 128 380 92C364 62 338 42 318 43C311 43 306 44 302 46z"/><path fill="none" stroke="#2c1f1b" stroke-width="4" stroke-linecap="round" d="M302 48C312 66 311 88 303 107"/><path fill="none" stroke="#75605a" stroke-opacity=".55" stroke-width="9" stroke-linecap="round" d="M150 118C168 84 198 62 236 54"/><path fill="none" stroke="#35241f" stroke-width="8" stroke-linecap="round" d="M190 181C208 172 230 172 249 181M318 187C334 180 352 182 367 191"/><ellipse cx="217" cy="226" rx="33" ry="27" fill="#fff"/><ellipse cx="335" cy="231" rx="31" ry="26" fill="#fff"/><circle cx="217" cy="226" r="26" fill="#2b1a16"/><circle cx="332" cy="231" r="25" fill="#2b1a16"/><path fill="#6b4034" d="M202 236A17 17 0 0 0 232 236C224 242 210 242 202 236zM318 241A16 16 0 0 0 346 241C338 247 326 247 318 241z"/><circle cx="208" cy="217" r="7" fill="#fff"/><circle cx="323" cy="223" r="6.500" fill="#fff"/><path fill="none" stroke="#1f1310" stroke-width="7" stroke-linecap="round" stroke-linejoin="round" d="M176 209L188 212C202 198 232 196 247 218M304 222C318 204 346 202 361 218L373 215"/><path fill="none" stroke="#eeb09f" stroke-width="5" stroke-linecap="round" d="M267 271C273 276 281 276 286 272"/><path fill="#e58f7f" d="M243 294C254 291 266 291 274 294C283 291 294 293 305 297C292 308 282 312 271 311C260 310 252 303 243 294z"/><path fill="none" stroke="#b9604f" stroke-width="3.500" stroke-linecap="round" d="M243 294C256 299 288 301 305 297"/></g>`,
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
