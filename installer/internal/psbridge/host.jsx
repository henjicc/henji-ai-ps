// 在 Photoshop 的 ExtendScript 引擎里运行（ES3，没有 JSON）。只用 Photoshop 2021 已有的接口。
$.global.henji = (function () {
    var s = function (id) { return stringIDToTypeID(id); };
    var c = function (id) { return charIDToTypeID(id); };

    function encode(v) {
        if (v === null || v === undefined) return "null";
        if (typeof v === "number") return isFinite(v) ? String(v) : "null";
        if (typeof v === "boolean") return String(v);
        if (typeof v === "string") {
            var out = "";
            for (var i = 0; i < v.length; i++) {
                var code = v.charCodeAt(i);
                if (code === 34 || code === 92) out += "\\" + v.charAt(i);
                else if (code < 32 || code > 126) out += "\\u" + ("000" + code.toString(16)).slice(-4);
                else out += v.charAt(i);
            }
            return '"' + out + '"';
        }
        var parts = [], k;
        if (v instanceof Array) {
            for (k = 0; k < v.length; k++) parts.push(encode(v[k]));
            return "[" + parts.join(",") + "]";
        }
        for (k in v) if (v.hasOwnProperty(k)) parts.push(encode(k) + ":" + encode(v[k]));
        return "{" + parts.join(",") + "}";
    }

    // DOM 返回的坐标跟随用户的标尺单位，临时换成像素再还原。
    function inPixels(fn) {
        var old = app.preferences.rulerUnits;
        if (old !== Units.PIXELS) app.preferences.rulerUnits = Units.PIXELS;
        try { return fn(); } finally {
            if (old !== Units.PIXELS) app.preferences.rulerUnits = old;
        }
    }

    function px(v) { return typeof v === "number" ? v : v.as("px"); }

    function selectionBounds(doc) {
        try {
            var b = doc.selection.bounds;
            return [px(b[0]), px(b[1]), px(b[2]), px(b[3])];
        } catch (e) { return null; } // 没有选区时会抛错
    }

    function depthOf(doc) {
        if (doc.bitsPerChannel === BitsPerChannelType.SIXTEEN) return 16;
        if (doc.bitsPerChannel === BitsPerChannelType.THIRTYTWO) return 32;
        return doc.bitsPerChannel === BitsPerChannelType.ONE ? 1 : 8;
    }

    function findDocument(id) {
        for (var i = 0; i < app.documents.length; i++) if (app.documents[i].id === id) return app.documents[i];
        throw new Error("原文档已关闭");
    }

    function state() {
        var out = { version: app.version, document: null };
        if (!app.documents.length) return out;
        return inPixels(function () {
            var doc = app.activeDocument;
            out.document = {
                id: doc.id, name: doc.name, width: px(doc.width), height: px(doc.height),
                depth: depthOf(doc), mode: String(doc.mode).replace("DocumentMode.", ""),
                selection: selectionBounds(doc)
            };
            return out;
        });
    }

    // 当前历史记录的编号。改动选区也会产生新记录，所以编号没变就说明选区没变。
    function historyId() {
        var ref = new ActionReference();
        ref.putProperty(s("property"), s("ID"));
        ref.putEnumerated(s("historyState"), s("ordinal"), s("targetEnum"));
        return executeActionGet(ref).getInteger(s("ID"));
    }

    // 像素和选区由桥的导出模块读出，随本次结果一起返回。
    function capturePixels() {
        if (!app.documents.length) throw new Error("没有打开的文档");
        var doc = app.activeDocument, d = new ActionDescriptor();
        d.putObject(c("Usng"), s("com.henjicc.ps-bridge.capture"), new ActionDescriptor());
        // 导出模块读完像素就以“取消”提前结束，省去 Photoshop 反复开关面板的时间。
        try { executeAction(c("Expr"), d, DialogModes.NO); } catch (e) {}
        return { documentId: doc.id, depth: depthOf(doc), history: historyId() };
    }

    // 在合并后的副本上裁剪并存成 PNG，不动原文档和它的历史记录。
    function capture(args) {
        if (!app.documents.length) throw new Error("没有打开的文档");
        return inPixels(function () {
            var doc = app.activeDocument, sel = selectionBounds(doc);
            var w = px(doc.width), h = px(doc.height), b = sel || [0, 0, w, h];
            b = [Math.max(0, Math.floor(b[0])), Math.max(0, Math.floor(b[1])), Math.min(w, Math.ceil(b[2])), Math.min(h, Math.ceil(b[3]))];
            if (b[2] <= b[0] || b[3] <= b[1]) throw new Error("选区在画布外");
            var dup = doc.duplicate("henji-capture", true);
            try {
                app.activeDocument = dup;
                dup.selection.deselect();
                if (b[0] > 0 || b[1] > 0 || b[2] < w || b[3] < h) dup.crop([b[0], b[1], b[2], b[3]]);
                if (dup.bitsPerChannel === BitsPerChannelType.THIRTYTWO) dup.bitsPerChannel = BitsPerChannelType.SIXTEEN;
                if (dup.mode !== DocumentMode.RGB) dup.changeMode(ChangeMode.RGB);
                try {
                    dup.convertProfile("sRGB IEC61966-2.1", Intent.RELATIVECOLORIMETRIC, true, true);
                } catch (e) {} // 文档没有色彩配置时无法转换，按原值输出
                var png = new PNGSaveOptions();
                png.compression = 1;
                dup.saveAs(new File(args.path), png, true, Extension.LOWERCASE);
            } finally {
                dup.close(SaveOptions.DONOTSAVECHANGES);
                app.activeDocument = doc;
            }
            return true;
        });
    }

    // 智能对象的四角坐标包含透明边，图层 bounds 不包含，所以只能用前者对位。
    function smartObjectRect() {
        var ref = new ActionReference();
        ref.putProperty(s("property"), s("smartObjectMore"));
        ref.putEnumerated(s("layer"), s("ordinal"), s("targetEnum"));
        var list = executeActionGet(ref).getObjectValue(s("smartObjectMore")).getList(s("transform"));
        var x = [], y = [];
        for (var i = 0; i < 8; i += 2) { x.push(list.getDouble(i)); y.push(list.getDouble(i + 1)); }
        return [Math.min.apply(null, x), Math.min.apply(null, y), Math.max.apply(null, x), Math.max.apply(null, y)];
    }

    // 一步置入到 t（左、上、右、下）。Photoshop 以选区中心为基准，没有选区时以画布中心为基准，
    // 并按 72 ppi 与文档分辨率的比例放大图片。
    function placeFile(doc, path, size, t) {
        var base = selectionBounds(doc) || [0, 0, px(doc.width), px(doc.height)];
        var scale = 7200 / doc.resolution;
        run(c("Plc "), function (d) {
            d.putPath(c("null"), new File(path));
            putTransform(d, (t[0] + t[2] - base[0] - base[2]) / 2, (t[1] + t[3] - base[1] - base[3]) / 2,
                (t[2] - t[0]) / size[0] * scale, (t[3] - t[1]) / size[1] * scale);
        });
        // “置入时调整图像大小”等首选项会改变结果，以实际位置为准再校正一次。
        var r = smartObjectRect();
        if (Math.abs(r[0] - t[0]) + Math.abs(r[1] - t[1]) + Math.abs(r[2] - t[2]) + Math.abs(r[3] - t[3]) < 0.02) return;
        run(c("Trnf"), function (d) {
            d.putReference(c("null"), target("layer"));
            putTransform(d, (t[0] + t[2] - r[0] - r[2]) / 2, (t[1] + t[3] - r[1] - r[3]) / 2,
                (t[2] - t[0]) / (r[2] - r[0]) * 100, (t[3] - t[1]) / (r[3] - r[1]) * 100);
        });
    }

    function putTransform(d, dx, dy, w, h) {
        var offset = new ActionDescriptor(), pixels = c("#Pxl"), percent = c("#Prc");
        d.putEnumerated(c("FTcs"), c("QCSt"), c("Qcsa"));
        offset.putUnitDouble(c("Hrzn"), pixels, dx);
        offset.putUnitDouble(c("Vrtc"), pixels, dy);
        d.putObject(c("Ofst"), c("Ofst"), offset);
        d.putUnitDouble(c("Wdth"), percent, w);
        d.putUnitDouble(c("Hght"), percent, h);
    }

    function run(event, fill) {
        var d = new ActionDescriptor();
        fill(d);
        executeAction(event, d, DialogModes.NO);
    }

    function target(kind) {
        var ref = new ActionReference();
        ref.putEnumerated(s(kind), s("ordinal"), s("targetEnum"));
        return ref;
    }

    function saveSelection(doc) {
        run(s("duplicate"), function (d) {
            var ref = new ActionReference();
            ref.putProperty(s("channel"), s("selection"));
            d.putReference(s("null"), ref);
        });
        return doc.channels[doc.channels.length - 1];
    }

    function selectLayerPixels() {
        run(s("set"), function (d) {
            var to = new ActionReference(), from = new ActionReference();
            to.putProperty(s("channel"), s("selection"));
            from.putEnumerated(s("channel"), s("channel"), s("transparencyEnum"));
            d.putReference(s("null"), to);
            d.putReference(s("to"), from);
        });
    }

    function revealSelectionMask() {
        run(s("make"), function (d) {
            var at = new ActionReference();
            at.putEnumerated(s("channel"), s("channel"), s("mask"));
            d.putClass(s("new"), s("channel"));
            d.putReference(s("at"), at);
            d.putEnumerated(s("using"), s("userMaskEnabled"), s("revealSelection"));
        });
    }

    function placeSteps(doc, args) {
        var t = args.bounds, unchanged = historyId() === args.history;
        // 置入会清除选区，先存成通道，最后还给用户。
        var saved = selectionBounds(doc) ? saveSelection(doc) : null;
        try {
            placeFile(doc, args.path, args.size, t);
            var rect = smartObjectRect();
            if (args.maskPath) {
                if (saved && unchanged) doc.selection.load(saved);
                else { // 选区已变：用采集时的选区。它存在一张图的透明度里，借临时图层载入。
                    placeFile(doc, args.maskPath, [t[2] - t[0], t[3] - t[1]], t);
                    selectLayerPixels();
                    run(s("delete"), function (d) { d.putReference(s("null"), target("layer")); });
                }
                revealSelectionMask();
            }
            return { layer: doc.activeLayer.name, rect: rect };
        } finally {
            if (saved) {
                doc.selection.load(saved);
                saved.remove();
            }
        }
    }

    function place(args) {
        return inPixels(function () {
            var doc = findDocument(args.documentId);
            if (app.activeDocument !== doc) app.activeDocument = doc;
            // suspendHistory 只接受源码字符串，用全局变量传参和取结果。
            var job = $.global.henjiJob = { run: function () { this.result = placeSteps(doc, args); } };
            try {
                doc.suspendHistory(args.name, "$.global.henjiJob.run()");
                return job.result;
            } finally { delete $.global.henjiJob; }
        });
    }

    var api = { state: state, capture: capture, capturePixels: capturePixels, place: place };
    return {
        call: function (name, args) {
            var dialogs = app.displayDialogs;
            app.displayDialogs = DialogModes.NO;
            try { return encode({ ok: api[name](args) }); } catch (e) {
                return encode({ error: String(e.message || e), line: e.line });
            } finally { app.displayDialogs = dialogs; }
        }
    };
})();
"ready"
