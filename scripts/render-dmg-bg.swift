#!/usr/bin/env swift
// Generates 1x (660x372 @72dpi) and 2x (1320x744 @144dpi) Retina DMG Finder background PNGs
// for macOS drag-to-Applications installation, matching 痕迹 AI's #09A8F7 brand visual identity.
// Usage (from repo root): swift scripts/render-dmg-bg.swift

import AppKit
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

func drawBackground(scale: CGFloat, outputPath: String) throws {
    let logicalW: CGFloat = 660
    let logicalH: CGFloat = 372
    let pixelW = Int(logicalW * scale)
    let pixelH = Int(logicalH * scale)

    let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
    guard let ctx = CGContext(
        data: nil,
        width: pixelW,
        height: pixelH,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
        fatalError("Failed to create CGContext")
    }

    // Flip coordinate system to top-left origin in logical points
    ctx.translateBy(x: 0, y: CGFloat(pixelH))
    ctx.scaleBy(x: scale, y: -scale)
    ctx.setAllowsAntialiasing(true)
    ctx.setShouldAntialias(true)
    ctx.setAllowsFontSmoothing(true)
    ctx.setShouldSmoothFonts(true)

    // 1. Pure white background (#FFFFFF) for crisp black Finder icon labels in both Light & Dark Mode
    ctx.setFillColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: logicalW, height: logicalH))

    // 2. Ultra-subtle angular cyan-blue geometric framing accents echoing 痕迹 AI mark (#09A8F7 at 5% opacity)
    ctx.setFillColor(CGColor(srgbRed: 9.0/255.0, green: 168.0/255.0, blue: 247.0/255.0, alpha: 0.052))
    func fillQuad(_ pts: [(CGFloat, CGFloat)]) {
        ctx.beginPath()
        ctx.move(to: CGPoint(x: pts[0].0, y: pts[0].1))
        for p in pts.dropFirst() {
            ctx.addLine(to: CGPoint(x: p.0, y: p.1))
        }
        ctx.closePath()
        ctx.fillPath()
    }
    fillQuad([(68, 34), (90, 34), (44, 250), (22, 250)])
    fillQuad([(106, 16), (134, 16), (82, 260), (54, 260)])
    fillQuad([(562, 94), (586, 94), (538, 320), (514, 320)])
    fillQuad([(602, 74), (632, 74), (578, 330), (548, 330)])

    // 3. Center brand cyan-blue pill (#09A8F7) with crisp white right arrow at (330, 172)
    let pillRect = CGRect(x: 298, y: 154, width: 64, height: 36)
    let pillPath = CGPath(roundedRect: pillRect, cornerWidth: 18, cornerHeight: 18, transform: nil)
    ctx.setFillColor(CGColor(srgbRed: 9.0/255.0, green: 168.0/255.0, blue: 247.0/255.0, alpha: 1))
    ctx.addPath(pillPath)
    ctx.fillPath()

    // White arrow inside pill
    ctx.setStrokeColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
    ctx.setLineWidth(2.4)
    ctx.setLineCap(.round)
    ctx.setLineJoin(.round)
    ctx.beginPath()
    ctx.move(to: CGPoint(x: 318, y: 172))
    ctx.addLine(to: CGPoint(x: 342, y: 172))
    ctx.move(to: CGPoint(x: 335, y: 165))
    ctx.addLine(to: CGPoint(x: 343, y: 172))
    ctx.addLine(to: CGPoint(x: 335, y: 179))
    ctx.strokePath()

    // 4. Crisp native macOS text via NSGraphicsContext (top-left flipped)
    let nsCtx = NSGraphicsContext(cgContext: ctx, flipped: true)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = nsCtx

    func drawCenteredText(_ text: String, y: CGFloat, fontSize: CGFloat, weight: NSFont.Weight, color: NSColor, kern: CGFloat = 0) {
        let font = NSFont(name: "PingFangSC-Medium", size: fontSize) ?? NSFont.systemFont(ofSize: fontSize, weight: weight)
        let style = NSMutableParagraphStyle()
        style.alignment = .center
        let attrs: [NSAttributedString.Key: Any] = [
            .font: font,
            .foregroundColor: color,
            .paragraphStyle: style,
            .kern: kern,
        ]
        let attrStr = NSAttributedString(string: text, attributes: attrs)
        let size = attrStr.size()
        let rect = CGRect(x: 0, y: y - size.height / 2, width: logicalW, height: size.height + 4)
        attrStr.draw(in: rect)
    }

    // Top minimal brand subtitle
    drawCenteredText(
        "痕迹 AI - PS 版  ·  Photoshop 智能创作插件",
        y: 44,
        fontSize: 12,
        weight: .medium,
        color: NSColor(srgbRed: 148.0/255.0, green: 163.0/255.0, blue: 184.0/255.0, alpha: 1),
        kern: 0.6
    )

    // Bottom drag-to-Applications guidance line
    drawCenteredText(
        "将「痕迹 AI - PS 版」拖到右侧 Applications 完成安装",
        y: 326,
        fontSize: 13,
        weight: .medium,
        color: NSColor(srgbRed: 100.0/255.0, green: 116.0/255.0, blue: 139.0/255.0, alpha: 1),
        kern: 0.2
    )

    NSGraphicsContext.restoreGraphicsState()

    guard let image = ctx.makeImage() else {
        fatalError("Failed to create CGImage")
    }

    let url = URL(fileURLWithPath: outputPath)
    try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    guard let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else {
        fatalError("Failed to create PNG destination")
    }
    let dpi = 72.0 * scale
    let props: [CFString: Any] = [
        kCGImagePropertyDPIWidth: dpi,
        kCGImagePropertyDPIHeight: dpi,
    ]
    CGImageDestinationAddImage(dest, image, props as CFDictionary)
    guard CGImageDestinationFinalize(dest) else {
        fatalError("Failed to write PNG")
    }
}

try drawBackground(scale: 1.0, outputPath: "public/icons/dmg-background.png")
try drawBackground(scale: 2.0, outputPath: "public/icons/dmg-background@2x.png")
print("Generated public/icons/dmg-background.png (1x) and dmg-background@2x.png (2x)")
