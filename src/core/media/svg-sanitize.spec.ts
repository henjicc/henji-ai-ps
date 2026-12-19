import { describe, expect, it } from "vitest";
import {
  extractSvgFromText,
  isSvgBytes,
  isSvgDataUrl,
  isSvgUrlHint,
  MAX_SVG_BYTES,
  sanitizeSvgBytes,
  sanitizeSvgText,
} from "./svg-sanitize";

describe("svg-sanitize", () => {
  it("normalizes clean vector SVG with xmlns, viewBox, and integer width/height", () => {
    const input =
      '<svg viewBox="0 0 200 100"><defs><linearGradient id="g1"><stop offset="0%" stop-color="#f00"/></linearGradient></defs><rect width="200" height="100" fill="url(#g1)"/></svg>';
    const result = sanitizeSvgText(input);
    expect(result.width).toBe(200);
    expect(result.height).toBe(100);
    expect(result.svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(result.svg).toContain('width="200"');
    expect(result.svg).toContain('height="100"');
    expect(result.svg).toContain('fill="url(#g1)"');
  });

  it("strips dangerous elements (<script>, <foreignObject>, <metadata>, SMIL, <feImage>) and event attributes", () => {
    const malicious = `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128" onload="alert(1)">
      <metadata><![CDATA[{"local_path":"C:/Users/demo/file.png"}]]></metadata>
      <script>alert('xss')</script>
      <foreignObject width="100" height="100"><div xmlns="http://www.w3.org/1999/xhtml">bad</div></foreignObject>
      <filter id="f"><feImage href="http://127.0.0.1:8188/secret"/></filter>
      <rect x="0" y="0" width="64" height="64" onclick="evil()" fill="#00f">
        <animate attributeName="x" from="0" to="10" dur="1s"/>
        <set attributeName="fill" to="#f00"/>
      </rect>
    </svg>`;
    const result = sanitizeSvgText(malicious);
    expect(result.svg).not.toContain("<script");
    expect(result.svg).not.toContain("foreignObject");
    expect(result.svg).not.toContain("<metadata");
    expect(result.svg).not.toContain("local_path");
    expect(result.svg).not.toContain("feImage");
    expect(result.svg).not.toContain("<animate");
    expect(result.svg).not.toContain("<set");
    expect(result.svg).not.toContain("onload");
    expect(result.svg).not.toContain("onclick");
    expect(result.svg).toContain("<rect");
    expect(result.svg).toContain('fill="#00f"');
  });

  it("blocks external href/xlink:href/url() while keeping internal #fragment and raster data URIs", () => {
    const input = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="100" height="100">
      <defs><path id="p1" d="M0 0 L10 10"/></defs>
      <use href="#p1"/>
      <use xlink:href="https://evil.example/a.svg#p1"/>
      <image href="http://127.0.0.1/ssrf.png" width="10" height="10"/>
      <image href="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" width="10" height="10"/>
      <image href="data:image/png;base64,iVBORw0KGgo=" width="10" height="10"/>
      <rect width="10" height="10" fill="url(https://evil.example/grad.svg#g)"/>
    </svg>`;
    const result = sanitizeSvgText(input);
    expect(result.svg).toContain('href="#p1"');
    expect(result.svg).toContain("data:image/png;base64,iVBORw0KGgo=");
    expect(result.svg).not.toContain("evil.example");
    expect(result.svg).not.toContain("127.0.0.1");
    expect(result.svg).not.toContain("data:image/svg+xml");
  });

  it("strips CSS @import, expression(), image-set(), and CSS backslash-escaped url() smuggling", () => {
    const input = `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
      <style>
        @import url("https://evil.example/a.css");
        .a { fill: \\75 rl(https://evil.example/x); }
        .b { background: image-set(url(https://evil.example/y) 1x); }
        .c { fill: #112233; stroke: #445566; }
      </style>
      <rect class="c" style="fill: url(https://evil.example/z); stroke: #000" width="50" height="50"/>
    </svg>`;
    const result = sanitizeSvgText(input);
    expect(result.svg).not.toContain("evil.example");
    expect(result.svg).not.toContain("@import");
    expect(result.svg).not.toContain("image-set");
    expect(result.svg).toContain("stroke: #000");
  });

  it("rejects DOCTYPE, ENTITY, xml-stylesheet PI, NUL bytes, non-SVG roots, and oversized payloads", () => {
    expect(() =>
      sanitizeSvgText(
        '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg>&xxe;</svg>',
      ),
    ).toThrow();
    expect(() =>
      sanitizeSvgText(
        '<?xml-stylesheet type="text/xsl" href="evil.xsl"?><svg></svg>',
      ),
    ).toThrow();
    expect(() =>
      sanitizeSvgText("<html><body>not svg</body></html>"),
    ).toThrow();
    expect(() =>
      sanitizeSvgBytes(new Uint8Array([0x3c, 0x73, 0x76, 0x67, 0x00, 0x3e])),
    ).toThrow(/NUL/);
    expect(() => sanitizeSvgBytes(new Uint8Array(MAX_SVG_BYTES + 1))).toThrow(
      /maximum size/i,
    );
  });

  it("rejects overly deep SVG trees to prevent stack/DoS attacks", () => {
    const depth = 140;
    const nested = `${"<g>".repeat(depth)}<rect width="1" height="1"/>${"</g>".repeat(depth)}`;
    expect(() =>
      sanitizeSvgText(`<svg width="10" height="10">${nested}</svg>`),
    ).toThrow(/depth/i);
  });

  it("detects SVG bytes, data URLs, URL hints, and extracts fenced SVG text", () => {
    const svgBytes = new TextEncoder().encode(
      '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"></svg>',
    );
    expect(isSvgBytes(svgBytes)).toBe(true);
    expect(isSvgBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe(false);
    expect(isSvgDataUrl("data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=")).toBe(
      true,
    );
    expect(isSvgDataUrl("data:image/png;base64,iVBORw0KGgo=")).toBe(false);
    expect(isSvgUrlHint("https://cdn.example.com/out/logo.svg?token=abc")).toBe(
      true,
    );
    expect(isSvgUrlHint("https://cdn.example.com/out/photo.png")).toBe(false);
    expect(
      extractSvgFromText(
        'Here is your vector:\n```svg\n<svg width="10" height="10"><circle r="4"/></svg>\n```',
      ),
    ).toBe('<svg width="10" height="10"><circle r="4"/></svg>');
  });

  it("blocks double-backslash CSS smuggling, unclosed url(, ReDoS, marker/xml:base, 1e308 NaN, and <use> DAG bombs", () => {
    // Double-backslash CSS escape bypass & unclosed url(
    const cssAttack = `<svg xmlns="http://www.w3.org/2000/svg" xml:base="https://evil.example/" width="10" height="10">
      <style>@\\\\69 mport "https://evil.example/a.css"; rect{background:url("https://evil.example/ssrf}</style>
      <path d="M0 0 L5 5" marker="url(https://evil.example/m#a)" style="fill:url(https://evil.example/eof"/>
    </svg>`;
    const res = sanitizeSvgText(cssAttack);
    expect(res.svg).not.toContain("evil.example");
    expect(res.svg).not.toContain("xml:base");
    expect(res.svg).not.toContain("marker=");

    // ReDoS with 4000 spaces inside unclosed url( must finish fast (<100ms)
    const start = Date.now();
    const redos = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><style>a{b:url(${" ".repeat(4000)}}</style></svg>`;
    expect(sanitizeSvgText(redos).svg).not.toContain("url(");
    expect(Date.now() - start).toBeLessThan(200);

    // 1e308 float overflow must never produce NaN dimensions
    const huge = sanitizeSvgText(
      '<svg xmlns="http://www.w3.org/2000/svg" width="1e308" viewBox="0 0 1 100"/>',
    );
    expect(Number.isFinite(huge.width)).toBe(true);
    expect(Number.isFinite(huge.height)).toBe(true);
    expect(huge.svg).not.toContain("NaN");

    // Numeric #0 ID and multiline RFC 2045 base64 <image> must be preserved
    const valid = sanitizeSvgText(
      `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64">
        <defs><linearGradient id="0"><stop offset="0%" stop-color="#f00"/></linearGradient></defs>
        <rect width="64" height="64" fill="url(#0)"/>
        <image href="data:image/png;base64,\niVBORw0KGgo=" width="10" height="10"/>
      </svg>`,
    );
    expect(valid.svg).toContain('fill="url(#0)"');
    expect(valid.svg).toContain('href="data:image/png;base64,iVBORw0KGgo="');

    // <use> exponential DAG bomb rejected
    let defs = '<g id="g0"><rect width="1" height="1"/></g>';
    for (let i = 1; i <= 25; i += 1) {
      defs += `<g id="g${i}"><use href="#g${i - 1}"/><use href="#g${i - 1}"/></g>`;
    }
    expect(() =>
      sanitizeSvgText(
        `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><defs>${defs}</defs><use href="#g25"/></svg>`,
      ),
    ).toThrow(/expansion|limit/i);

    // isSvgBytes detects DOCTYPE svg and >2KB leading comment so sanitizer cannot be bypassed
    const bigComment = new TextEncoder().encode(
      `<!-- ${"a".repeat(4000)} --><svg xmlns="http://www.w3.org/2000/svg"></svg>`,
    );
    expect(isSvgBytes(bigComment)).toBe(true);
    expect(
      isSvgBytes(
        new TextEncoder().encode('<!DOCTYPE svg><svg></svg>'),
      ),
    ).toBe(true);
  });

  it("handles deep linear <use> chains iteratively without stack overflow and strips huge code fences in O(N)", () => {
    let defs200 = '<g id="a0"><rect width="1" height="1"/></g>';
    for (let i = 1; i <= 200; i += 1) {
      defs200 += `<g id="a${i}"><use href="#a${i - 1}"/></g>`;
    }
    const validChain = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><defs>${defs200}</defs><use href="#a200"/></svg>`;
    expect(sanitizeSvgText(validChain).width).toBe(10);

    // 1200-deep chain must hit element limit cleanly instead of RangeError stack overflow
    let defs1200 = '<g id="n0"><rect width="1" height="1"/></g>';
    for (let i = 1; i <= 1200; i += 1) {
      defs1200 += `<g id="n${i}"><use href="#n${i - 1}"/></g>`;
    }
    const deepChain = `<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><defs>${defs1200}</defs><use href="#n1200"/></svg>`;
    expect(() => sanitizeSvgText(deepChain)).toThrow(/expansion|limit/i);

    const start = Date.now();
    const adversarialFence = `\`\`\`svg${" ".repeat(100_000)}<svg width="8" height="8"></svg>`;
    expect(extractSvgFromText(adversarialFence)).toBe(
      '<svg width="8" height="8"></svg>',
    );
    expect(Date.now() - start).toBeLessThan(200);
  });
});
