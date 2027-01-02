// 在 Photoshop 的 ExtendScript 引擎里运行（ES3，没有 JSON）。只用 Photoshop 2021 已有的接口。
$.global.henji = (function () {
    var s = function (id) { return stringIDToTypeID(id); };
    var c = function (id) { return charIDToTypeID(id); };

    var currentStep = "";
    var currentStepLine = 0;

    function setStep(step) {
        currentStep = step ? String(step) : "";
        currentStepLine = 0;
    }

    function readPsVersion() {
        try { return app.version ? String(app.version) : ""; } catch (eV) { return ""; }
    }

    var ID_TO_UNIT = {};
    ID_TO_UNIT[c("#Pxl")] = "pixelsUnit";
    ID_TO_UNIT[c("#Prc")] = "percentUnit";
    ID_TO_UNIT[c("#Pnt")] = "pointsUnit";
    ID_TO_UNIT[c("#Ang")] = "angleUnit";
    ID_TO_UNIT[c("#Rsl")] = "densityUnit";
    ID_TO_UNIT[c("#Rlt")] = "distanceUnit";
    ID_TO_UNIT[c("#Mlm")] = "millimetersUnit";
    ID_TO_UNIT[c("#Nne")] = "noneUnit";

    // Always delegate to Photoshop's native stringIDToTypeID first; hardcoding 4-char
    // overrides risks non-existent charIDs (e.g. 'BcbS' for bicubicSmoother) that crash PS.
    function toID(key) {
        if (typeof key === "number") return key;
        var sid = s(key);
        if (sid) return sid;
        if (key && key.length === 4) return c(key);
        return sid;
    }

    function idToKey(id) {
        if (ID_TO_UNIT.hasOwnProperty(id)) return ID_TO_UNIT[id];
        var str = typeIDToStringID(id);
        if (str) return str;
        return typeIDToCharID(id);
    }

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

    function docPathOf(doc) {
        try { return doc.fullName ? doc.fullName.fsName : ""; } catch (e) { return ""; }
    }

    function docColorProfileOf(doc) {
        try { return doc.colorProfileName || ""; } catch (e) { return ""; }
    }

    function findDocument(id) {
        for (var i = 0; i < app.documents.length; i++) if (app.documents[i].id === id) return app.documents[i];
        throw new Error("原文档已关闭");
    }

    function readTheme() {
        try {
            var ref = new ActionReference();
            ref.putProperty(c("Prpr"), s("kuiBrightnessLevel"));
            ref.putEnumerated(c("capp"), c("Ordn"), c("Trgt"));
            var val = typeIDToStringID(executeActionGet(ref).getEnumerationValue(s("kuiBrightnessLevel")));
            // Photoshop official kuiBrightnessLevel enum strings (darkest -> lightest):
            // kPanelBrightnessDarkGray (#323232), kPanelBrightnessMediumGray (#535353, default),
            // kPanelBrightnessLightGray (#b8b8b8), kPanelBrightnessOriginal (#f0f0f0).
            if (val === "kPanelBrightnessDarkGray") return "darkest";
            if (val === "kPanelBrightnessMediumGray") return "dark";
            if (val === "kPanelBrightnessLightGray") return "medium";
            if (val === "kPanelBrightnessOriginal") return "light";
        } catch (e) {}
        return "dark";
    }

    function readLocale() {
        try {
            return app.locale ? String(app.locale) : "";
        } catch (e) {}
        return "";
    }

    function readCurrentToolId() {
        try {
            var ref = new ActionReference();
            ref.putProperty(c("Prpr"), s("tool"));
            ref.putEnumerated(c("capp"), c("Ordn"), c("Trgt"));
            var desc = executeActionGet(ref);
            if (desc.hasKey(s("tool"))) {
                return idToKey(desc.getEnumerationType(s("tool")));
            }
        } catch (e) {}
        return "";
    }

    function readForegroundColor() {
        try {
            var rgb = app.foregroundColor.rgb;
            return {
                red: Math.round(rgb.red),
                green: Math.round(rgb.green),
                blue: Math.round(rgb.blue)
            };
        } catch (e) {
            return { red: 0, green: 0, blue: 0 };
        }
    }

    function readDocHistoryInfo(doc) {
        var count = 0;
        var activeIdx = -1;
        try {
            count = doc.historyStates.length;
            // O(1) ActionManager lookup avoids O(N) DOM equality loops on deep history stacks.
            try {
                var href = new ActionReference();
                href.putProperty(c("Prpr"), s("itemIndex"));
                href.putEnumerated(c("HstS"), c("Ordn"), c("Trgt"));
                var idx1 = executeActionGet(href).getInteger(s("itemIndex"));
                if (idx1 >= 1 && idx1 <= count) {
                    activeIdx = idx1 - 1;
                }
            } catch (eAM) {}
            if (activeIdx < 0) {
                var cur = doc.activeHistoryState;
                for (var i = count - 1; i >= 0; i--) {
                    if (doc.historyStates[i] === cur) { activeIdx = i; break; }
                }
            }
        } catch (e) {}
        return { count: count, activeIndex: activeIdx };
    }

    function normalizeBlendModeName(raw) {
        if (!raw) return "normal";
        var sName = String(raw).replace("BlendMode.", "");
        var map = {
            "normal": "normal", "NORMAL": "normal",
            "multiply": "multiply", "MULTIPLY": "multiply",
            "screen": "screen", "SCREEN": "screen",
            "overlay": "overlay", "OVERLAY": "overlay",
            "softLight": "softLight", "SOFTLIGHT": "softLight",
            "hardLight": "hardLight", "HARDLIGHT": "hardLight",
            "colorDodge": "colorDodge", "COLORDODGE": "colorDodge",
            "linearDodge": "linearDodge", "LINEARDODGE": "linearDodge",
            "colorBurn": "colorBurn", "COLORBURN": "colorBurn",
            "linearBurn": "linearBurn", "LINEARBURN": "linearBurn",
            "darken": "darken", "DARKEN": "darken",
            "lighten": "lighten", "LIGHTEN": "lighten",
            "difference": "difference", "DIFFERENCE": "difference",
            "exclusion": "exclusion", "EXCLUSION": "exclusion",
            "hue": "hue", "HUE": "hue",
            "saturation": "saturation", "SATURATION": "saturation",
            "color": "color", "COLOR": "color",
            "luminosity": "luminosity", "LUMINOSITY": "luminosity",
            "passThrough": "passThrough", "PASSTHROUGH": "passThrough"
        };
        return map.hasOwnProperty(sName) ? map[sName] : sName;
    }

    function toExtendScriptBlendMode(name) {
        var key = String(name || "normal").toLowerCase().replace(/[^a-z]/g, "");
        if (key === "multiply") return BlendMode.MULTIPLY;
        if (key === "screen") return BlendMode.SCREEN;
        if (key === "overlay") return BlendMode.OVERLAY;
        if (key === "softlight") return BlendMode.SOFTLIGHT;
        if (key === "hardlight") return BlendMode.HARDLIGHT;
        if (key === "colordodge") return BlendMode.COLORDODGE;
        if (key === "lineardodge") return BlendMode.LINEARDODGE;
        if (key === "colorburn") return BlendMode.COLORBURN;
        if (key === "linearburn") return BlendMode.LINEARBURN;
        if (key === "darken") return BlendMode.DARKEN;
        if (key === "lighten") return BlendMode.LIGHTEN;
        if (key === "difference") return BlendMode.DIFFERENCE;
        if (key === "exclusion") return BlendMode.EXCLUSION;
        if (key === "hue") return BlendMode.HUE;
        if (key === "saturation") return BlendMode.SATURATION;
        if (key === "color" || key === "colorblend") return BlendMode.COLORBLEND;
        if (key === "luminosity") return BlendMode.LUMINOSITY;
        if (key === "passthrough") return BlendMode.PASSTHROUGH;
        return BlendMode.NORMAL;
    }

    function layerKindName(code) {
        if (code === 1) return "pixel";
        if (code === 2) return "adjustment";
        if (code === 3) return "text";
        if (code === 4) return "vector";
        if (code === 5) return "smartObject";
        if (code === 6) return "video";
        if (code === 7) return "group";
        if (code === 8) return "threeD";
        if (code === 9) return "gradientFill";
        if (code === 10) return "patternFill";
        if (code === 11) return "solidColor";
        if (code === 12) return "background";
        return "normal";
    }

    function readActiveLayerIds(docId) {
        var ids = [];
        try {
            var ref = new ActionReference();
            ref.putProperty(c("Prpr"), s("targetLayersIDs"));
            ref.putIdentifier(c("Dcmn"), docId);
            var desc = executeActionGet(ref);
            if (desc.hasKey(s("targetLayersIDs"))) {
                var list = desc.getList(s("targetLayersIDs"));
                for (var i = 0; i < list.count; i++) {
                    ids.push(list.getReference(i).getIdentifier(c("Lyr ")));
                }
            }
        } catch (e) {}
        if (!ids.length) {
            try {
                var lref = new ActionReference();
                lref.putProperty(c("Prpr"), s("layerID"));
                lref.putEnumerated(c("Lyr "), c("Ordn"), c("Trgt"));
                ids.push(executeActionGet(lref).getInteger(s("layerID")));
            } catch (e2) {}
        }
        return ids;
    }

    function readBoundsDesc(desc) {
        try {
            var b = desc.getObjectValue(s("bounds"));
            var l = b.getUnitDoubleValue(c("Left"));
            var t = b.getUnitDoubleValue(c("Top "));
            var r = b.getUnitDoubleValue(c("Rght"));
            var bt = b.getUnitDoubleValue(c("Btom"));
            return { left: l, top: t, right: r, bottom: bt, width: r - l, height: bt - t };
        } catch (e) {
            return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
        }
    }

    function readRectNumber(obj, key) {
        if (!obj.hasKey(key)) return null;
        var t = obj.getType(key);
        if (t === DescValueType.UNITDOUBLE) return obj.getUnitDoubleValue(key);
        if (t === DescValueType.DOUBLETYPE) return obj.getDouble(key);
        if (t === DescValueType.INTEGERTYPE) return obj.getInteger(key);
        return null;
    }

    function readArtboardBoundsDesc(desc) {
        try {
            if (!desc.hasKey(s("artboard"))) return null;
            var ab = desc.getObjectValue(s("artboard"));
            if (!ab || !ab.hasKey(s("artboardRect"))) return null;
            var r = ab.getObjectValue(s("artboardRect"));
            var l = readRectNumber(r, s("left"));
            var t = readRectNumber(r, s("top"));
            var rg = readRectNumber(r, s("right"));
            var bt = readRectNumber(r, s("bottom"));
            if (l === null || t === null || rg === null || bt === null) return null;
            var rl = Math.round(l);
            var rt = Math.round(t);
            var w = Math.round(rg - l);
            var h = Math.round(bt - t);
            if (w <= 0 || h <= 0) return null;
            return { left: rl, top: rt, right: rl + w, bottom: rt + h, width: w, height: h };
        } catch (e) {
            return null;
        }
    }

    function readDocLayerHeader(docId) {
        var cref = new ActionReference();
        cref.putProperty(c("Prpr"), s("numberOfLayers"));
        cref.putIdentifier(c("Dcmn"), docId);
        var count = executeActionGet(cref).getInteger(s("numberOfLayers"));
        var hasBg = false;
        try {
            var bref = new ActionReference();
            bref.putProperty(c("Prpr"), s("hasBackgroundLayer"));
            bref.putIdentifier(c("Dcmn"), docId);
            var bdesc = executeActionGet(bref);
            hasBg = bdesc.hasKey(s("hasBackgroundLayer")) && bdesc.getBoolean(s("hasBackgroundLayer"));
        } catch (eBg) {}
        return { count: count, hasBg: hasBg };
    }

    function readBoundsObjectStrict(desc, propName) {
        try {
            var pid = s(propName);
            if (!desc.hasKey(pid)) return null;
            var b = desc.getObjectValue(pid);
            if (!b) return null;
            var l = readRectNumber(b, c("Left"));
            var t = readRectNumber(b, c("Top "));
            var r = readRectNumber(b, c("Rght"));
            var bt = readRectNumber(b, c("Btom"));
            if (l === null || t === null || r === null || bt === null) return null;
            return { width: r - l, height: bt - t };
        } catch (e) {
            return null;
        }
    }

    function readLayerLocked(ld, isBg) {
        if (isBg) return true;
        try {
            if (ld.hasKey(s("layerLocking"))) {
                var lockDesc = ld.getObjectValue(s("layerLocking"));
                if (lockDesc) {
                    var lockKeys = [
                        "protectAll",
                        "protectComposite",
                        "protectPosition",
                        "protectTransparency",
                        "protectArtboardAutonest"
                    ];
                    for (var k = 0; k < lockKeys.length; k++) {
                        var kid = s(lockKeys[k]);
                        if (lockDesc.hasKey(kid) && lockDesc.getBoolean(kid)) {
                            return true;
                        }
                    }
                }
            }
        } catch (eL) {}
        return false;
    }

    function readLayerClipped(ld) {
        try {
            if (ld.hasKey(s("group"))) {
                return ld.getBoolean(s("group"));
            }
        } catch (eCl) {}
        return false;
    }

    function readHasEffects(ld) {
        try {
            if (!ld.hasKey(s("layerEffects"))) return false;
            var fx = ld.getObjectValue(s("layerEffects"));
            if (!fx) return false;
            var cnt = fx.count;
            if (cnt <= 0) return false;
            if (cnt === 1 && fx.getKey(0) === s("scale")) return false;
            return true;
        } catch (eFx) {}
        return false;
    }

    function readIsEmptyPixelLayer(ld, sec, kindCode, isBg, isAb) {
        if (sec !== "layerSectionContent") return false;
        if (kindCode !== 1 || isBg || isAb) return false;
        try {
            if (ld.hasKey(s("textKey")) || ld.hasKey(s("smartObject")) ||
                ld.hasKey(s("smartObjectMore")) || ld.hasKey(s("adjustment"))) {
                return false;
            }
            var bNoFx = readBoundsObjectStrict(ld, "boundsNoEffects");
            if (bNoFx !== null) {
                return bNoFx.width === 0 && bNoFx.height === 0;
            }
            var bMain = readBoundsObjectStrict(ld, "bounds");
            if (bMain !== null) {
                return bMain.width === 0 && bMain.height === 0;
            }
        } catch (eEm) {}
        return false;
    }

    // 用 ActionDescriptor 线性扫描图层树，大文档（上百图层）下比遍历 DOM 快一个数量级。
    // detailed 仅在扩展显式调用 getLayers 时启用，避免拖慢常规 fullState 同步。
    function readLayerTree(docId, detailed) {
        var root = [];
        try {
            var hdr = readDocLayerHeader(docId);
            var count = hdr.count;
            var startIdx = hdr.hasBg ? 0 : 1;
            var stack = [root];
            var maxScan = 2000;
            var scanned = 0;
            for (var idx = count; idx >= startIdx && scanned < maxScan; idx--) {
                scanned++;
                var lref = new ActionReference();
                lref.putIndex(c("Lyr "), idx);
                lref.putIdentifier(c("Dcmn"), docId);
                var ld = executeActionGet(lref);
                var sec = "layerSectionContent";
                if (ld.hasKey(s("layerSection"))) {
                    sec = typeIDToStringID(ld.getEnumerationValue(s("layerSection")));
                }
                if (sec === "layerSectionEnd") {
                    if (stack.length > 1) stack.pop();
                    continue;
                }
                var kindCode = ld.hasKey(s("layerKind")) ? ld.getInteger(s("layerKind")) : 1;
                var isBg = ld.hasKey(s("background")) ? ld.getBoolean(s("background")) : false;
                var isAb = ld.hasKey(s("artboardEnabled")) ? ld.getBoolean(s("artboardEnabled")) : false;
                var abBounds = isAb ? readArtboardBoundsDesc(ld) : null;
                var hasUM = ld.hasKey(s("hasUserMask")) ? ld.getBoolean(s("hasUserMask")) : false;
                var hasVM = ld.hasKey(s("hasVectorMask")) ? ld.getBoolean(s("hasVectorMask")) : false;
                var bm = "normal";
                if (ld.hasKey(c("Md  "))) {
                    bm = normalizeBlendModeName(idToKey(ld.getEnumerationValue(c("Md  "))));
                }
                var opacity = ld.hasKey(s("opacity")) ? Math.round(ld.getInteger(s("opacity")) * 100 / 255) : 100;
                var node = {
                    id: ld.getInteger(s("layerID")),
                    itemIndex: idx,
                    name: ld.getString(s("name")),
                    kind: sec === "layerSectionStart" ? "group" : layerKindName(kindCode),
                    visible: ld.hasKey(s("visible")) ? ld.getBoolean(s("visible")) : true,
                    opacity: opacity,
                    blendMode: bm,
                    hasUserMask: hasUM,
                    hasVectorMask: hasVM,
                    isBackgroundLayer: isBg,
                    isArtboard: isAb,
                    bounds: readBoundsDesc(ld)
                };
                if (detailed) {
                    node.locked = readLayerLocked(ld, isBg);
                    node.clipped = readLayerClipped(ld);
                    node.hasMask = hasUM || hasVM;
                    node.hasEffects = readHasEffects(ld);
                    node.isEmpty = readIsEmptyPixelLayer(ld, sec, kindCode, isBg, isAb);
                }
                if (abBounds) node.artboardBounds = abBounds;
                var currentList = stack[stack.length - 1];
                currentList.push(node);
                if (sec === "layerSectionStart") {
                    node.layers = [];
                    stack.push(node.layers);
                }
            }
        } catch (e) {}
        return root;
    }

    function getLayers() {
        if (!app.documents.length || !app.activeDocument) {
            return { activeLayerIds: [], layers: [] };
        }
        return inPixels(function () {
            var doc = app.activeDocument;
            return {
                activeLayerIds: readActiveLayerIds(doc.id),
                layers: readLayerTree(doc.id, true)
            };
        });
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

    function fullState(args) {
        var includeLayers = !(args && args.includeLayers === false);
        var out = {
            version: app.version,
            theme: readTheme(),
            locale: readLocale(),
            currentToolId: readCurrentToolId(),
            foregroundColor: readForegroundColor(),
            activeDocumentId: null,
            documents: []
        };
        if (!app.documents.length) return out;
        return inPixels(function () {
            var active = app.activeDocument;
            out.activeDocumentId = active ? active.id : null;
            for (var i = 0; i < app.documents.length; i++) {
                var doc = app.documents[i];
                var isActive = active && doc.id === active.id;
                var hinfo = isActive ? readDocHistoryInfo(doc) : { count: 0, activeIndex: -1 };
                var item = {
                    id: doc.id,
                    title: doc.name,
                    name: doc.name,
                    width: px(doc.width),
                    height: px(doc.height),
                    resolution: doc.resolution,
                    depth: depthOf(doc),
                    mode: String(doc.mode).replace("DocumentMode.", ""),
                    colorProfileName: docColorProfileOf(doc),
                    path: docPathOf(doc),
                    selection: isActive ? selectionBounds(doc) : null,
                    activeLayerIds: isActive ? readActiveLayerIds(doc.id) : [],
                    historyCount: hinfo.count,
                    activeHistoryIndex: hinfo.activeIndex,
                    layers: (isActive && includeLayers) ? readLayerTree(doc.id) : []
                };
                out.documents.push(item);
            }
            return out;
        });
    }

    // --- UXP batchPlay <-> ExtendScript ActionDescriptor 双向转换 ---

    function buildRef(spec) {
        var ref = new ActionReference();
        var items = (spec instanceof Array) ? spec : [spec];
        for (var i = 0; i < items.length; i++) {
            var it = items[i];
            if (!it) continue;
            if (it._property !== undefined) {
                if (it._ref === "application" && it._property === "foregroundColor") {
                    ref.putProperty(c("Clr "), c("FrgC"));
                } else {
                    var propClass = it._ref ? toID(it._ref) : c("Prpr");
                    ref.putProperty(propClass, toID(it._property));
                }
            } else if (it._id !== undefined) {
                ref.putIdentifier(toID(it._ref), it._id);
            } else if (it._index !== undefined) {
                ref.putIndex(toID(it._ref), it._index);
            } else if (it._name !== undefined) {
                ref.putName(toID(it._ref), String(it._name));
            } else if (it._enum !== undefined) {
                ref.putEnumerated(toID(it._ref), toID(it._enum), toID(it._value));
            } else if (it._offset !== undefined) {
                ref.putOffset(toID(it._ref), it._offset);
            } else if (it._ref !== undefined) {
                ref.putClass(toID(it._ref));
            }
        }
        return ref;
    }

    function isRefObj(v) {
        if (!v || typeof v !== "object" || v instanceof Array) return false;
        return v._ref !== undefined || v._property !== undefined;
    }

    function isRefArray(arr) {
        if (!(arr instanceof Array) || !arr.length) return false;
        return isRefObj(arr[0]);
    }

    function buildList(arr) {
        var list = new ActionList();
        for (var i = 0; i < arr.length; i++) {
            var v = arr[i];
            if (v === null || v === undefined) continue;
            if (typeof v === "boolean") list.putBoolean(v);
            else if (typeof v === "number") {
                if (Math.floor(v) === v && v >= -2147483648 && v <= 2147483647) list.putInteger(v);
                else list.putDouble(v);
            } else if (typeof v === "string") list.putString(v);
            else if (v instanceof Array) list.putList(buildList(v));
            else if (v._unit !== undefined) list.putUnitDouble(toID(v._unit), Number(v._value));
            else if (v._enum !== undefined && v._ref === undefined) list.putEnumerated(toID(v._enum), toID(v._value));
            else if (v._class !== undefined) list.putClass(toID(v._class));
            else if (v._path !== undefined) list.putPath(new File(v._path));
            else if (isRefObj(v)) list.putReference(buildRef(v));
            else if (v._obj !== undefined) list.putObject(toID(v._obj), buildDescriptor(v));
        }
        return list;
    }

    function putField(ad, key, v) {
        if (v === null || v === undefined) return;
        var k = toID(key);
        if (typeof v === "boolean") ad.putBoolean(k, v);
        else if (typeof v === "number") {
            if (Math.floor(v) === v && v >= -2147483648 && v <= 2147483647) ad.putInteger(k, v);
            else ad.putDouble(k, v);
        } else if (typeof v === "string") ad.putString(k, v);
        else if (v instanceof Array) {
            if (key === "_target" || (key === "null" && isRefArray(v)) || isRefArray(v)) {
                ad.putReference(key === "_target" ? c("null") : k, buildRef(v));
            } else {
                ad.putList(k, buildList(v));
            }
        } else if (typeof v === "object") {
            if (v._unit !== undefined) ad.putUnitDouble(k, toID(v._unit), Number(v._value));
            else if (v._enum !== undefined && v._ref === undefined) ad.putEnumerated(k, toID(v._enum), toID(v._value));
            else if (v._class !== undefined) ad.putClass(k, toID(v._class));
            else if (v._path !== undefined) ad.putPath(k, new File(v._path));
            else if (isRefObj(v)) ad.putReference(key === "_target" ? c("null") : k, buildRef(v));
            else if (v._obj !== undefined) ad.putObject(k, toID(v._obj), buildDescriptor(v));
        }
    }

    function buildDescriptor(obj) {
        var ad = new ActionDescriptor();
        var forceDouble = obj._obj === "classFloatRect";
        for (var k in obj) {
            if (!obj.hasOwnProperty(k)) continue;
            if (k === "_obj" || k === "_isCommand" || k === "_options") continue;
            if (forceDouble && typeof obj[k] === "number") {
                ad.putDouble(toID(k), obj[k]);
                continue;
            }
            putField(ad, k, obj[k]);
        }
        return ad;
    }

    function fromReference(ref) {
        var out = [];
        var cur = ref;
        // ExtendScript's ActionReference.getContainer() returns an empty wrapper with a NULL
        // internal pointer at the top of the chain instead of null; calling getForm() on that
        // sentinel throws Error 1208 ("NULL pointer encountered"), which signals end-of-chain.
        for (var depth = 0; cur && depth < 32; depth++) {
            var form, cls;
            try {
                form = cur.getForm();
                cls = idToKey(cur.getDesiredClass());
            } catch (eEnd) {
                break;
            }
            try {
                if (form === ReferenceFormType.PROPERTY) {
                    out.push({ _ref: cls, _property: idToKey(cur.getProperty()) });
                } else if (form === ReferenceFormType.IDENTIFIER) {
                    out.push({ _ref: cls, _id: cur.getIdentifier() });
                } else if (form === ReferenceFormType.INDEX) {
                    out.push({ _ref: cls, _index: cur.getIndex() });
                } else if (form === ReferenceFormType.NAME) {
                    out.push({ _ref: cls, _name: cur.getName() });
                } else if (form === ReferenceFormType.ENUMERATED) {
                    out.push({ _ref: cls, _enum: idToKey(cur.getEnumeratedType()), _value: idToKey(cur.getEnumeratedValue()) });
                } else if (form === ReferenceFormType.OFFSET) {
                    out.push({ _ref: cls, _offset: cur.getOffset() });
                } else if (form === ReferenceFormType.CLASSTYPE) {
                    out.push({ _ref: cls });
                } else {
                    break;
                }
            } catch (eItem) {
                break;
            }
            try { cur = cur.getContainer(); } catch (eCont) { break; }
        }
        return out;
    }

    function fromList(list) {
        var out = [];
        if (!list) return out;
        var count = 0;
        try { count = list.count; } catch (eCnt) { return out; }
        for (var i = 0; i < count; i++) {
            try {
                var t = list.getType(i);
                if (t === DescValueType.BOOLEANTYPE) out.push(list.getBoolean(i));
                else if (t === DescValueType.INTEGERTYPE) out.push(list.getInteger(i));
                else if (t === DescValueType.DOUBLETYPE) out.push(list.getDouble(i));
                else if (t === DescValueType.UNITDOUBLE) out.push({ _unit: idToKey(list.getUnitDoubleType(i)), _value: list.getUnitDoubleValue(i) });
                else if (t === DescValueType.STRINGTYPE) out.push(list.getString(i));
                else if (t === DescValueType.ENUMERATEDTYPE) out.push({ _enum: idToKey(list.getEnumerationType(i)), _value: idToKey(list.getEnumerationValue(i)) });
                else if (t === DescValueType.CLASSTYPE) out.push({ _class: idToKey(list.getClass(i)) });
                else if (t === DescValueType.OBJECTTYPE) {
                    var sub = fromDescriptor(list.getObjectValue(i));
                    sub._obj = idToKey(list.getObjectType(i));
                    out.push(sub);
                } else if (t === DescValueType.LISTTYPE) out.push(fromList(list.getList(i)));
                else if (t === DescValueType.REFERENCETYPE) out.push(fromReference(list.getReference(i)));
                else if (t === DescValueType.ALIASTYPE) {
                    try { out.push({ _path: list.getPath(i).fsName, _kind: "local" }); } catch (e) { out.push(null); }
                }
            } catch (eElem) {}
        }
        return out;
    }

    function fromDescriptor(ad) {
        var out = {};
        if (!ad) return out;
        var count = 0;
        try { count = ad.count; } catch (eCnt) { return out; }
        for (var i = 0; i < count; i++) {
            try {
                var key = ad.getKey(i);
                var name = idToKey(key);
                var t = ad.getType(key);
                if (t === DescValueType.BOOLEANTYPE) out[name] = ad.getBoolean(key);
                else if (t === DescValueType.INTEGERTYPE) out[name] = ad.getInteger(key);
                else if (t === DescValueType.DOUBLETYPE) out[name] = ad.getDouble(key);
                else if (t === DescValueType.UNITDOUBLE) out[name] = { _unit: idToKey(ad.getUnitDoubleType(key)), _value: ad.getUnitDoubleValue(key) };
                else if (t === DescValueType.STRINGTYPE) out[name] = ad.getString(key);
                else if (t === DescValueType.ENUMERATEDTYPE) out[name] = { _enum: idToKey(ad.getEnumerationType(key)), _value: idToKey(ad.getEnumerationValue(key)) };
                else if (t === DescValueType.CLASSTYPE) out[name] = { _class: idToKey(ad.getClass(key)) };
                else if (t === DescValueType.OBJECTTYPE) {
                    var sub = fromDescriptor(ad.getObjectValue(key));
                    sub._obj = idToKey(ad.getObjectType(key));
                    out[name] = sub;
                } else if (t === DescValueType.LISTTYPE) out[name] = fromList(ad.getList(key));
                else if (t === DescValueType.REFERENCETYPE) out[name] = fromReference(ad.getReference(key));
                else if (t === DescValueType.ALIASTYPE) {
                    try { out[name] = { _path: ad.getPath(key).fsName, _kind: "local" }; } catch (e) {}
                } else if (DescValueType.LARGEINTEGERTYPE && t === DescValueType.LARGEINTEGERTYPE) {
                    try { out[name] = ad.getLargeInteger(key); } catch (e2) {}
                }
            } catch (eKey) {}
        }
        return out;
    }

    function isSelectionPropertyGet(item) {
        if (!item || item._obj !== "get" || !item._target) return false;
        var arr = (item._target instanceof Array) ? item._target : [item._target];
        return arr.length > 0 && arr[0] && arr[0]._property === "selection";
    }

    function runBatchPlayStep(item) {
        var objName = (item && typeof item._obj === "string" && item._obj) ? item._obj : "unknown";
        if (!item || !item._obj) {
            return {
                failed: true,
                obj: objName,
                line: 0,
                message: "Missing _obj in batchPlay descriptor",
                value: { _obj: "error", message: "Missing _obj in batchPlay descriptor", result: -1 }
            };
        }
        try {
            if (item._obj === "get") {
                var ref = buildRef(item._target || item["null"]);
                var got = executeActionGet(ref);
                var mapped = fromDescriptor(got);
                if (isSelectionPropertyGet(item) && !mapped.hasOwnProperty("selection")) {
                    return { failed: false, value: {} };
                }
                return { failed: false, value: mapped };
            }
            if (item._obj === "exportSelectionAsFileTypePressed" && item.destFolder) {
                var expTarget = (item._target instanceof Array) ? item._target[0] : item._target;
                var expLayerId = (expTarget && typeof expTarget._id === "number") ? expTarget._id : activeLayerId();
                var folderPath = String(item.destFolder).replace(/[\\\/]+$/, "");
                var outPath = folderPath + "/layer_" + expLayerId + ".png";
                captureLayerPng({
                    documentId: app.activeDocument ? app.activeDocument.id : 0,
                    layerId: expLayerId,
                    path: outPath,
                    trimTransparent: true
                });
                return { failed: false, value: {} };
            }
            var ad = buildDescriptor(item);
            var res = executeAction(toID(item._obj), ad, DialogModes.NO);
            return { failed: false, value: res ? fromDescriptor(res) : {} };
        } catch (e) {
            if (isSelectionPropertyGet(item)) {
                return { failed: false, value: {} };
            }
            var msg = String(e.message || e);
            return {
                failed: true,
                obj: objName,
                line: (typeof e.line === "number" && e.line > 0) ? e.line : 0,
                message: msg,
                value: { _obj: "error", message: msg, result: e.number || -1 }
            };
        }
    }

    function batchPlay(args) {
        var descriptors = args && args.descriptors ? args.descriptors : [];
        var withState = args && args.withState === true;
        var historyName = (args && typeof args.historyName === "string")
            ? args.historyName.replace(/^\s+|\s+$/g, "")
            : "";

        if (historyName) {
            if (!descriptors.length) {
                if (withState) setStep("read_state");
                return {
                    results: [],
                    state: withState ? fullState() : null
                };
            }
            setStep("validate_doc");
            if (!app.documents.length || !app.activeDocument) {
                throw new Error("没有打开的文档，无法合并历史记录");
            }
            var doc = app.activeDocument;
            var preHistId = 0;
            try { preHistId = historyId(); } catch (ePreH) {}

            var batchState = {
                results: [],
                completed: 0,
                failedIndex: -1,
                failedObj: "",
                failLine: 0,
                failMessage: ""
            };
            var prevJob = $.global.henjiJob;
            $.global.henjiJob = {
                run: function () {
                    for (var i = 0; i < descriptors.length; i++) {
                        var dObj = (descriptors[i] && typeof descriptors[i]._obj === "string" && descriptors[i]._obj)
                            ? descriptors[i]._obj : "unknown";
                        setStep("step_" + (i + 1) + "/" + descriptors.length + ":" + dObj);
                        var step = runBatchPlayStep(descriptors[i]);
                        if (step.failed) {
                            batchState.failedIndex = i;
                            batchState.failedObj = step.obj || dObj;
                            batchState.failLine = step.line || 0;
                            batchState.failMessage = step.message || "batchPlay step failed";
                            throw new Error(batchState.failMessage);
                        }
                        batchState.results.push(step.value);
                        batchState.completed = i + 1;
                    }
                }
            };
            try {
                doc.suspendHistory(historyName, "$.global.henjiJob.run()");
            } catch (eBatch) {
                var rolledBack = false;
                if (preHistId > 0) {
                    try {
                        if (historyId() === preHistId) {
                            rolledBack = true;
                        } else if (selectHistoryById(preHistId)) {
                            rolledBack = true;
                        }
                    } catch (eRb) {}
                }
                var failIdx = batchState.failedIndex >= 0 ? batchState.failedIndex : batchState.completed;
                var failObj = batchState.failedObj || ((descriptors[failIdx] && typeof descriptors[failIdx]._obj === "string" && descriptors[failIdx]._obj) ? descriptors[failIdx]._obj : "unknown");
                currentStep = "step_" + (failIdx + 1) + "/" + descriptors.length + ":" + failObj;
                if (batchState.failLine > 0) {
                    currentStepLine = batchState.failLine;
                }
                var baseMsg = batchState.failMessage || String(eBatch.message || eBatch);
                var detail = "batchPlay 第 " + (failIdx + 1) + "/" + descriptors.length + " 步执行失败：" + baseMsg;
                if (batchState.completed > 0) {
                    detail += rolledBack
                        ? "（前 " + batchState.completed + " 步已部分执行，已回滚到执行前状态）"
                        : "（前 " + batchState.completed + " 步已部分执行，未能自动回滚到执行前状态）";
                } else {
                    detail += "（未产生前置部分执行）";
                }
                throw new Error(detail);
            } finally {
                if (prevJob === undefined) {
                    delete $.global.henjiJob;
                } else {
                    $.global.henjiJob = prevJob;
                }
            }
            if (withState) setStep("read_state");
            return {
                results: batchState.results,
                state: withState ? fullState() : null
            };
        }

        var results = [];
        var failedSteps = [];
        for (var j = 0; j < descriptors.length; j++) {
            var dObj2 = (descriptors[j] && typeof descriptors[j]._obj === "string" && descriptors[j]._obj)
                ? descriptors[j]._obj : "unknown";
            setStep("step_" + (j + 1) + "/" + descriptors.length + ":" + dObj2);
            var stepRes = runBatchPlayStep(descriptors[j]);
            results.push(stepRes.value);
            if (stepRes.failed) {
                failedSteps.push({
                    index: j + 1,
                    total: descriptors.length,
                    obj: stepRes.obj || dObj2,
                    step: "step_" + (j + 1) + "/" + descriptors.length + ":" + (stepRes.obj || dObj2),
                    line: stepRes.line || 0,
                    message: stepRes.message || ""
                });
            }
        }
        var out = {
            results: results,
            state: null
        };
        if (failedSteps.length > 0) {
            out.failedSteps = failedSteps;
            out.psVersion = readPsVersion();
        }
        if (withState) {
            setStep("read_state");
            out.state = fullState();
        }
        return out;
    }

    // 当前历史记录的编号。改动选区也会产生新记录，所以编号没变就说明选区没变。
    function historyId() {
        var ref = new ActionReference();
        ref.putProperty(s("property"), s("ID"));
        ref.putEnumerated(s("historyState"), s("ordinal"), s("targetEnum"));
        return executeActionGet(ref).getInteger(s("ID"));
    }

    // 像素和选区由桥的导出模块读出，随本次结果一起返回。
    function capturePixels(args) {
        if (!app.documents.length) throw new Error("没有打开的文档");
        var prev = app.activeDocument;
        var doc = (args && args.documentId) ? findDocument(args.documentId) : prev;
        if (app.activeDocument !== doc) app.activeDocument = doc;
        try {
            var d = new ActionDescriptor();
            d.putObject(c("Usng"), s("com.henjicc.ps-bridge.capture"), new ActionDescriptor());
            // 导出模块读完像素就以“取消”提前结束，省去 Photoshop 反复开关面板的时间。
            try { executeAction(c("Expr"), d, DialogModes.NO); } catch (e) {}
            return { documentId: doc.id, depth: depthOf(doc), history: historyId() };
        } finally {
            if (prev && prev !== doc) {
                try { app.activeDocument = prev; } catch (e2) {}
            }
        }
    }

    // 建立 0-based ReadLayerDesc::sheetID -> 持久 ActionManager layerID 的映射（仅包含非组/画板内容层）。
    // 使用 putProperty 仅取 layerSection / layerID 两个标量字段，避免拉取完整图层描述符造成大文档卡顿。
    function buildSheetIndexToLayerIdMap(docId) {
        var map = {};
        try {
            var hdr = readDocLayerHeader(docId);
            var count = hdr.count;
            var startIdx = hdr.hasBg ? 0 : 1;
            var maxScan = 512;
            var scanned = 0;
            for (var idx = count; idx >= startIdx && scanned < maxScan; idx--) {
                scanned++;
                var sec = "layerSectionContent";
                try {
                    var sref = new ActionReference();
                    sref.putProperty(c("Prpr"), s("layerSection"));
                    sref.putIndex(c("Lyr "), idx);
                    sref.putIdentifier(c("Dcmn"), docId);
                    var sd = executeActionGet(sref);
                    if (sd.hasKey(s("layerSection"))) {
                        sec = typeIDToStringID(sd.getEnumerationValue(s("layerSection")));
                    }
                } catch (eSec) {}
                if (sec !== "layerSectionContent") continue;
                try {
                    var idref = new ActionReference();
                    idref.putProperty(c("Prpr"), s("layerID"));
                    idref.putIndex(c("Lyr "), idx);
                    idref.putIdentifier(c("Dcmn"), docId);
                    var idd = executeActionGet(idref);
                    if (idd.hasKey(s("layerID"))) {
                        var sheetIdx = idx - startIdx;
                        map[String(sheetIdx)] = idd.getInteger(s("layerID"));
                    }
                } catch (eId) {}
            }
        } catch (e) {}
        return map;
    }

    // 一次内存导出读取缩放合并图 + 各图层（含隐藏图层）缩略图，零副本零闪烁（需桥 v0.4.0+）。
    function captureLayerThumbnails(args) {
        if (!app.documents.length) throw new Error("没有打开的文档");
        var prev = app.activeDocument;
        var doc = (args && args.documentId) ? findDocument(args.documentId) : prev;
        if (app.activeDocument !== doc) app.activeDocument = doc;
        try {
            var sheetToLayerId = (args && args.skipLayerMap) ? {} : buildSheetIndexToLayerIdMap(doc.id);
            var opts = new ActionDescriptor();
            opts.putInteger(c("hjMd"), 1);
            opts.putInteger(c("hjMx"), (args && args.maxEdge > 0) ? Math.round(args.maxEdge) : 56);
            opts.putInteger(c("hjCn"), (args && args.maxCount > 0) ? Math.round(args.maxCount) : 128);
            opts.putInteger(c("hjCm"), (args && typeof args.compEdge === "number") ? Math.round(args.compEdge) : 512);
            var d = new ActionDescriptor();
            d.putObject(c("Usng"), s("com.henjicc.ps-bridge.capture"), opts);
            try { executeAction(c("Expr"), d, DialogModes.NO); } catch (e) {}
            return { documentId: doc.id, depth: depthOf(doc), sheetToLayerId: sheetToLayerId };
        } finally {
            if (prev && prev !== doc) {
                try { app.activeDocument = prev; } catch (e2) {}
            }
        }
    }

    // 一次内存导出读取指定单图层像素（需桥 v0.4.0+），不支持的类型自动留空以便回退。
    function captureSingleLayerPixels(args) {
        if (!app.documents.length) throw new Error("没有打开的文档");
        var prev = app.activeDocument;
        var doc = (args && args.documentId) ? findDocument(args.documentId) : prev;
        if (app.activeDocument !== doc) app.activeDocument = doc;
        try {
            // ReadLayerDesc::sheetID 是 0-based 层栈索引，等于 AM itemIndex - 1（无论是否有背景层）。
            var sheetIdx = -1;
            try {
                var iref = new ActionReference();
                iref.putProperty(c("Prpr"), s("itemIndex"));
                iref.putIdentifier(c("Lyr "), Math.round((args && args.layerId) || 0));
                iref.putIdentifier(c("Dcmn"), doc.id);
                var amIdx = executeActionGet(iref).getInteger(s("itemIndex"));
                if (amIdx >= 1) sheetIdx = amIdx - 1;
            } catch (eIdx) {}
            if (sheetIdx < 0) return { documentId: doc.id, depth: depthOf(doc) };
            var opts = new ActionDescriptor();
            opts.putInteger(c("hjMd"), 2);
            opts.putInteger(c("hjLy"), sheetIdx);
            opts.putInteger(c("hjMx"), (args && args.maxEdge > 0) ? Math.round(args.maxEdge) : 0);
            var d = new ActionDescriptor();
            d.putObject(c("Usng"), s("com.henjicc.ps-bridge.capture"), opts);
            try { executeAction(c("Expr"), d, DialogModes.NO); } catch (e) {}
            return { documentId: doc.id, depth: depthOf(doc), sheetIndex: sheetIdx };
        } finally {
            if (prev && prev !== doc) {
                try { app.activeDocument = prev; } catch (e2) {}
            }
        }
    }

    function readLayerScalarProp(docId, layerId, propStr) {
        var ref = new ActionReference();
        ref.putProperty(c("Prpr"), s(propStr));
        ref.putIdentifier(c("Lyr "), layerId);
        ref.putIdentifier(c("Dcmn"), docId);
        return executeActionGet(ref);
    }

    // 单次调用完成可直出校验 + 桥接内存导出（覆盖普通图层、智能对象、文字层及常规蒙版，零复制零闪烁）。
    // 图层组、可见图层样式、矢量/滤镜蒙版或剪切蒙版返回 usedDirect=false 由调用方回退到 captureLayerPng。
    function exportSingleLayerFast(args) {
        if (!app.documents.length) throw new Error("没有打开的文档");
        var prev = app.activeDocument;
        var doc = (args && args.documentId) ? findDocument(args.documentId) : prev;
        if (app.activeDocument !== doc) app.activeDocument = doc;
        try {
            var layerId = Math.round((args && args.layerId) || 0);
            if (layerId <= 0) return { documentId: doc.id, depth: depthOf(doc), usedDirect: false };

            // 1. 排除图层组/画板容器
            try {
                var secDesc = readLayerScalarProp(doc.id, layerId, "layerSection");
                if (secDesc.hasKey(s("layerSection"))) {
                    var sec = typeIDToStringID(secDesc.getEnumerationValue(s("layerSection")));
                    if (sec !== "layerSectionContent") {
                        return { documentId: doc.id, depth: depthOf(doc), usedDirect: false };
                    }
                }
            } catch (eSec) {}

            // 2. 排除调整图层（无独立内容像素）
            try {
                var kindDesc = readLayerScalarProp(doc.id, layerId, "layerKind");
                if (kindDesc.hasKey(s("layerKind")) && kindDesc.getInteger(s("layerKind")) === 2) {
                    return { documentId: doc.id, depth: depthOf(doc), usedDirect: false };
                }
            } catch (eKind) {}

            // 3. 排除剪切蒙版、矢量蒙版、智能滤镜蒙版与可见图层样式，确保所见即所得
            try {
                var grpDesc = readLayerScalarProp(doc.id, layerId, "group");
                if (grpDesc.hasKey(s("group")) && grpDesc.getBoolean(s("group"))) {
                    return { documentId: doc.id, depth: depthOf(doc), usedDirect: false };
                }
            } catch (eGrp) {}
            try {
                var vmDesc = readLayerScalarProp(doc.id, layerId, "hasVectorMask");
                if (vmDesc.hasKey(s("hasVectorMask")) && vmDesc.getBoolean(s("hasVectorMask"))) {
                    return { documentId: doc.id, depth: depthOf(doc), usedDirect: false };
                }
            } catch (eVm) {}
            try {
                var fmDesc = readLayerScalarProp(doc.id, layerId, "hasFilterMask");
                if (fmDesc.hasKey(s("hasFilterMask")) && fmDesc.getBoolean(s("hasFilterMask"))) {
                    return { documentId: doc.id, depth: depthOf(doc), usedDirect: false };
                }
            } catch (eFm) {}
            try {
                var fxDesc = readLayerScalarProp(doc.id, layerId, "layerEffects");
                if (fxDesc.hasKey(s("layerEffects"))) {
                    var fxVisible = true;
                    try {
                        var fvDesc = readLayerScalarProp(doc.id, layerId, "layerFXVisible");
                        if (fvDesc.hasKey(s("layerFXVisible"))) {
                            fxVisible = fvDesc.getBoolean(s("layerFXVisible"));
                        }
                    } catch (eFv) {}
                    if (fxVisible) {
                        return { documentId: doc.id, depth: depthOf(doc), usedDirect: false };
                    }
                }
            } catch (eFx) {}

            // 4. 读取 0-based sheetID 并直接走桥接内存导出
            var sheetIdx = -1;
            try {
                var amIdx = readLayerScalarProp(doc.id, layerId, "itemIndex").getInteger(s("itemIndex"));
                if (amIdx >= 1) sheetIdx = amIdx - 1;
            } catch (eIdx) {}
            if (sheetIdx < 0) return { documentId: doc.id, depth: depthOf(doc), usedDirect: false };

            var opts = new ActionDescriptor();
            opts.putInteger(c("hjMd"), 2);
            opts.putInteger(c("hjLy"), sheetIdx);
            opts.putInteger(c("hjMx"), (args && args.maxEdge > 0) ? Math.round(args.maxEdge) : 0);
            var d = new ActionDescriptor();
            d.putObject(c("Usng"), s("com.henjicc.ps-bridge.capture"), opts);
            try { executeAction(c("Expr"), d, DialogModes.NO); } catch (e) {}
            return { documentId: doc.id, depth: depthOf(doc), sheetIndex: sheetIdx, usedDirect: true };
        } finally {
            if (prev && prev !== doc) {
                try { app.activeDocument = prev; } catch (e2) {}
            }
        }
    }

    // 在合并后的副本上裁剪并存成 PNG，不动原文档和它的历史记录。
    function capture(args) {
        if (!app.documents.length) throw new Error("没有打开的文档");
        return inPixels(function () {
            var prev = app.activeDocument;
            var doc = (args && args.documentId) ? findDocument(args.documentId) : prev;
            if (app.activeDocument !== doc) app.activeDocument = doc;
            var sel = selectionBounds(doc);
            var w = px(doc.width), h = px(doc.height);
            var b = (args && args.bounds) ? args.bounds : (sel || [0, 0, w, h]);
            b = [Math.max(0, Math.floor(b[0])), Math.max(0, Math.floor(b[1])), Math.min(w, Math.ceil(b[2])), Math.min(h, Math.ceil(b[3]))];
            if (b[2] <= b[0] || b[3] <= b[1]) throw new Error("选区在画布外");
            var dup = doc.duplicate("henji-capture", true);
            try {
                app.activeDocument = dup;
                dup.selection.deselect();
                if (b[0] > 0 || b[1] > 0 || b[2] < w || b[3] < h) dup.crop([b[0], b[1], b[2], b[3]]);
                var cw = b[2] - b[0], ch = b[3] - b[1];
                if (args.targetWidth > 0 && args.targetHeight > 0 && (args.targetWidth < cw || args.targetHeight < ch)) {
                    dup.resizeImage(UnitValue(args.targetWidth, "px"), UnitValue(args.targetHeight, "px"), null, ResampleMethod.BILINEAR);
                }
                if (dup.bitsPerChannel === BitsPerChannelType.THIRTYTWO) {
                    try { dup.flatten(); } catch (eFl) {}
                    dup.bitsPerChannel = BitsPerChannelType.SIXTEEN;
                }
                if (dup.mode === DocumentMode.BITMAP) dup.changeMode(ChangeMode.GRAYSCALE);
                if (dup.mode !== DocumentMode.RGB) dup.changeMode(ChangeMode.RGB);
                try {
                    dup.convertProfile("sRGB IEC61966-2.1", Intent.RELATIVECOLORIMETRIC, true, true);
                } catch (e) {} // 文档没有色彩配置时无法转换，按原值输出
                var png = new PNGSaveOptions();
                png.compression = 1;
                dup.saveAs(new File(args.path), png, true, Extension.LOWERCASE);
            } finally {
                dup.close(SaveOptions.DONOTSAVECHANGES);
                if (prev) {
                    try { app.activeDocument = prev; } catch (e2) {}
                }
            }
            return true;
        });
    }

    // 导出单个图层像素（通过原图层 itemIndex 定位，防止 duplicate 后 layerID 变化）。
    function captureLayerPng(args) {
        if (!app.documents.length) throw new Error("没有打开的文档");
        return inPixels(function () {
            var prev = app.activeDocument;
            var doc = args.documentId ? findDocument(args.documentId) : prev;
            if (app.activeDocument !== doc) app.activeDocument = doc;
            var w = px(doc.width), h = px(doc.height);
            var b = args.bounds ? args.bounds : [0, 0, w, h];
            b = [Math.max(0, Math.floor(b[0])), Math.max(0, Math.floor(b[1])), Math.min(w, Math.ceil(b[2])), Math.min(h, Math.ceil(b[3]))];
            if (b[2] <= b[0] || b[3] <= b[1]) throw new Error("图层范围在画布外");

            // 读取源图层的 1-based itemIndex 与背景层标志，副本里用索引选中不受 layerID 重排影响。
            var srcItemIndex = -1;
            var hasBg = false;
            try {
                var dref = new ActionReference();
                dref.putProperty(c("Prpr"), s("hasBackgroundLayer"));
                dref.putIdentifier(c("Dcmn"), doc.id);
                hasBg = executeActionGet(dref).getBoolean(s("hasBackgroundLayer"));
                var iref = new ActionReference();
                iref.putProperty(c("Prpr"), s("itemIndex"));
                iref.putIdentifier(c("Lyr "), args.layerId);
                iref.putIdentifier(c("Dcmn"), doc.id);
                srcItemIndex = executeActionGet(iref).getInteger(s("itemIndex"));
            } catch (eIdx) {}

            var dup = doc.duplicate("henji-layer-capture", false);
            try {
                app.activeDocument = dup;
                var selectedInDup = false;
                if (srcItemIndex >= 0) {
                    try {
                        var dupIdx = hasBg ? (srcItemIndex - 1) : srcItemIndex;
                        run(s("select"), function (d) {
                            var ref = new ActionReference();
                            ref.putIndex(c("Lyr "), dupIdx);
                            d.putReference(c("null"), ref);
                            d.putBoolean(s("makeVisible"), true);
                        });
                        selectedInDup = true;
                    } catch (eSelIdx) {}
                }
                if (!selectedInDup) {
                    run(s("select"), function (d) {
                        var ref = new ActionReference();
                        ref.putIdentifier(c("Lyr "), args.layerId);
                        d.putReference(c("null"), ref);
                        d.putBoolean(s("makeVisible"), true);
                    });
                }
                try {
                    run(s("show"), function (d) {
                        var list = new ActionList();
                        var ref = new ActionReference();
                        ref.putEnumerated(c("Lyr "), c("Ordn"), c("Trgt"));
                        list.putReference(ref);
                        d.putList(c("null"), list);
                        d.putBoolean(s("toggleOptionsPalette"), true);
                    });
                } catch (eIso) {}
                dup.selection.deselect();
                if (args.trimTransparent) {
                    try { dup.trim(TrimType.TRANSPARENT, true, true, true, true); } catch (eTrim) {}
                } else if (b[0] > 0 || b[1] > 0 || b[2] < w || b[3] < h) {
                    dup.crop([b[0], b[1], b[2], b[3]]);
                }
                var lw = px(dup.width), lh = px(dup.height);
                if (args.targetWidth > 0 && args.targetHeight > 0 && (args.targetWidth < lw || args.targetHeight < lh)) {
                    dup.resizeImage(UnitValue(args.targetWidth, "px"), UnitValue(args.targetHeight, "px"), null, ResampleMethod.BILINEAR);
                } else if (args.maxEdge > 0 && Math.max(lw, lh) > args.maxEdge) {
                    var sc = args.maxEdge / Math.max(lw, lh);
                    var rw = Math.max(1, Math.round(lw * sc));
                    var rh = Math.max(1, Math.round(lh * sc));
                    dup.resizeImage(UnitValue(rw, "px"), UnitValue(rh, "px"), null, ResampleMethod.BILINEAR);
                }
                if (dup.bitsPerChannel === BitsPerChannelType.THIRTYTWO) {
                    try { dup.flatten(); } catch (eFl) {}
                    dup.bitsPerChannel = BitsPerChannelType.SIXTEEN;
                }
                if (dup.mode === DocumentMode.BITMAP) dup.changeMode(ChangeMode.GRAYSCALE);
                if (dup.mode !== DocumentMode.RGB) dup.changeMode(ChangeMode.RGB);
                try {
                    dup.convertProfile("sRGB IEC61966-2.1", Intent.RELATIVECOLORIMETRIC, true, true);
                } catch (eProf) {}
                var png = new PNGSaveOptions();
                png.compression = 1;
                dup.saveAs(new File(args.path), png, true, Extension.LOWERCASE);
            } finally {
                dup.close(SaveOptions.DONOTSAVECHANGES);
                if (prev) {
                    try { app.activeDocument = prev; } catch (e2) {}
                }
            }
            return { bounds: b };
        });
    }

    // 智能对象的四角坐标包含透明边，图层 bounds 不包含，所以只能用前者对位。
    function smartObjectInfo() {
        var ref = new ActionReference();
        ref.putProperty(s("property"), s("smartObjectMore"));
        ref.putEnumerated(s("layer"), s("ordinal"), s("targetEnum"));
        var so = executeActionGet(ref).getObjectValue(s("smartObjectMore"));
        var list = so.getList(s("transform"));
        var x = [], y = [];
        for (var i = 0; i < 8; i += 2) { x.push(list.getDouble(i)); y.push(list.getDouble(i + 1)); }
        var nw = 0, nh = 0;
        try {
            var sz = so.getObjectValue(s("size"));
            nw = sz.getDouble(c("Wdth"));
            nh = sz.getDouble(c("Hght"));
        } catch (e) {}
        return {
            rect: [Math.min.apply(null, x), Math.min.apply(null, y), Math.max.apply(null, x), Math.max.apply(null, y)],
            nativeWidth: nw,
            nativeHeight: nh
        };
    }

    function smartObjectRect() {
        return smartObjectInfo().rect;
    }

    function activeLayerId() {
        var ref = new ActionReference();
        ref.putProperty(c("Prpr"), s("layerID"));
        ref.putEnumerated(c("Lyr "), c("Ordn"), c("Trgt"));
        return executeActionGet(ref).getInteger(s("layerID"));
    }

    // 一步置入到 t（左、上、右、下）。Photoshop 以选区中心为基准，没有选区时以画布中心为基准，
    // 并按 72 ppi 与文档分辨率的比例放大图片。
    function placeFile(doc, path, size, t, fitMode, stepBase) {
        if (stepBase) setStep(stepBase);
        var base = selectionBounds(doc) || [0, 0, px(doc.width), px(doc.height)];
        var scale = 7200 / doc.resolution;
        var tw = t[2] - t[0], th = t[3] - t[1];
        var sw = size[0], sh = size[1];
        var sx = tw / sw * scale, sy = th / sh * scale;
        if (fitMode === "contain") {
            var u = Math.min(tw / sw, th / sh) * scale;
            sx = u; sy = u;
        } else if (fitMode === "cover") {
            var u2 = Math.max(tw / sw, th / sh) * scale;
            sx = u2; sy = u2;
        }
        run(c("Plc "), function (d) {
            d.putPath(c("null"), new File(path));
            putTransform(d, (t[0] + t[2] - base[0] - base[2]) / 2, (t[1] + t[3] - base[1] - base[3]) / 2, sx, sy);
        });
        // “置入时调整图像大小”等首选项会改变结果，以实际位置为准再校正一次。
        if (stepBase) setStep(stepBase + "_info");
        var info = smartObjectInfo();
        var r = info.rect;
        var curW = r[2] - r[0], curH = r[3] - r[1];
        if (curW <= 0 || curH <= 0) return info;
        var wantW = tw, wantH = th;
        if (fitMode === "contain") {
            var k = Math.min(tw / curW, th / curH);
            wantW = curW * k; wantH = curH * k;
        } else if (fitMode === "cover") {
            var k2 = Math.max(tw / curW, th / curH);
            wantW = curW * k2; wantH = curH * k2;
        }
        var targetLeft = (t[0] + t[2] - wantW) / 2;
        var targetTop = (t[1] + t[3] - wantH) / 2;
        var targetRight = targetLeft + wantW;
        var targetBottom = targetTop + wantH;
        if (Math.abs(r[0] - targetLeft) + Math.abs(r[1] - targetTop) + Math.abs(r[2] - targetRight) + Math.abs(r[3] - targetBottom) < 0.05) {
            return info;
        }
        if (stepBase) setStep(stepBase + "_align");
        run(c("Trnf"), function (d) {
            d.putReference(c("null"), target("layer"));
            putTransform(d,
                (targetLeft + targetRight - r[0] - r[2]) / 2,
                (targetTop + targetBottom - r[1] - r[3]) / 2,
                wantW / curW * 100, wantH / curH * 100,
                (r[0] + r[2]) / 2, (r[1] + r[3]) / 2);
        });
        return smartObjectInfo();
    }

    function putTransform(d, dx, dy, w, h, pivotX, pivotY) {
        var offset = new ActionDescriptor(), pixels = c("#Pxl"), percent = c("#Prc");
        if (typeof pivotX === "number" && typeof pivotY === "number") {
            d.putEnumerated(c("FTcs"), c("QCSt"), c("Qcsi"));
            var pos = new ActionDescriptor();
            pos.putUnitDouble(c("Hrzn"), pixels, pivotX);
            pos.putUnitDouble(c("Vrtc"), pixels, pivotY);
            d.putObject(c("Pstn"), c("Pnt "), pos);
        } else {
            d.putEnumerated(c("FTcs"), c("QCSt"), c("Qcsa"));
        }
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

    function deselectAll() {
        run(s("set"), function (d) {
            var ref = new ActionReference();
            ref.putProperty(c("Chnl"), c("fsel"));
            d.putReference(c("null"), ref);
            d.putEnumerated(c("T   "), c("Ordn"), c("None"));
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

    function hideAllMask() {
        run(s("make"), function (d) {
            var at = new ActionReference();
            at.putEnumerated(s("channel"), s("channel"), s("mask"));
            d.putClass(s("new"), s("channel"));
            d.putReference(s("at"), at);
            d.putEnumerated(s("using"), s("userMaskEnabled"), s("hideAll"));
        });
    }

    function setLayerMaskFeather(feather) {
        if (!feather || feather <= 0) return;
        run(s("set"), function (d) {
            d.putReference(c("null"), target("layer"));
            var to = new ActionDescriptor();
            to.putUnitDouble(s("userMaskFeather"), c("#Pxl"), feather);
            d.putObject(c("T   "), c("Lyr "), to);
        });
    }

    function setLayerLabelColor(colorName) {
        if (!colorName || colorName === "none") return;
        run(s("set"), function (d) {
            d.putReference(c("null"), target("layer"));
            var to = new ActionDescriptor();
            to.putEnumerated(s("color"), s("color"), toID(colorName));
            d.putObject(c("T   "), c("Lyr "), to);
        });
    }

    function selectLayerById(layerId) {
        run(s("select"), function (d) {
            var ref = new ActionReference();
            ref.putIdentifier(c("Lyr "), layerId);
            d.putReference(c("null"), ref);
            d.putBoolean(s("makeVisible"), false);
        });
    }

    function deleteLayerById(layerId) {
        run(s("delete"), function (d) {
            var ref = new ActionReference();
            ref.putIdentifier(c("Lyr "), layerId);
            d.putReference(c("null"), ref);
        });
    }

    function loadSelectionFromAlphaFile(doc, maskPath, maskSize, bounds) {
        placeFile(doc, maskPath, maskSize, bounds, "exact", "place_mask");
        setStep("load_mask_selection");
        selectLayerPixels();
        setStep("delete_temp_mask_layer");
        run(s("delete"), function (d) { d.putReference(c("null"), target("layer")); });
    }

    function placeSteps(doc, args) {
        setStep("save_selection");
        var t = args.bounds, unchanged = historyId() === args.history;
        // 置入会清除选区，先存成通道，最后还给用户。
        var saved = selectionBounds(doc) ? saveSelection(doc) : null;
        var stepFailed = false;
        try {
            placeFile(doc, args.path, args.size, t, "exact", "place_file");
            setStep("read_so_rect");
            var rect = smartObjectRect();
            if (args.maskPath) {
                if (saved && unchanged) {
                    setStep("load_saved_selection");
                    doc.selection.load(saved);
                } else { // 选区已变：用采集时的选区。它存在一张图的透明度里，借临时图层载入。
                    loadSelectionFromAlphaFile(doc, args.maskPath, [t[2] - t[0], t[3] - t[1]], t);
                }
                setStep("reveal_mask");
                revealSelectionMask();
            }
            setStep("read_result");
            return { layer: doc.activeLayer.name, rect: rect };
        } catch (ePlace) {
            stepFailed = true;
            throw ePlace;
        } finally {
            if (saved) {
                if (!stepFailed) setStep("restore_selection");
                doc.selection.load(saved);
                saved.remove();
            }
        }
    }

    function place(args) {
        return inPixels(function () {
            setStep("find_doc");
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

    // 复合放回：在单次 suspendHistory 里完成置入、对齐、蒙版、羽化、改名、标色与替换，一步撤销。
    function placeCompoundSteps(doc, args) {
        var prevActiveLayer = null;
        if (args.replaceLayerId) {
            try { selectLayerById(args.replaceLayerId); } catch (eSel) {}
        } else if (args.artboardId) {
            try { selectLayerById(args.artboardId); } catch (eAb) {}
        }
        var t = args.bounds;
        var info = placeFile(doc, args.path, args.size, t, args.fitMode || "exact", "place_file");
        setStep("read_layer_id");
        var placedId = activeLayerId();

        if (args.maskMode === "hidden") {
            setStep("hide_all_mask");
            hideAllMask();
            try { deselectAll(); } catch (eD) {}
            try {
                var whiteCol = new SolidColor();
                whiteCol.rgb.red = 255;
                whiteCol.rgb.green = 255;
                whiteCol.rgb.blue = 255;
                app.foregroundColor = whiteCol;
                run(s("select"), function (d) {
                    var ref = new ActionReference();
                    ref.putClass(s("paintbrushTool"));
                    d.putReference(c("null"), ref);
                });
            } catch (eBrush) {}
        } else if (args.maskPath) {
            var maskBounds = args.maskBounds || t;
            var maskSize = args.maskSize || [maskBounds[2] - maskBounds[0], maskBounds[3] - maskBounds[1]];
            loadSelectionFromAlphaFile(doc, args.maskPath, maskSize, maskBounds);
            if (args.expandPixels && args.expandPixels > 0) {
                setStep("expand_selection");
                run(c("Expn"), function (d) {
                    d.putUnitDouble(c("By  "), c("#Pxl"), args.expandPixels);
                    d.putBoolean(s("selectionModifyEffectAtCanvasBounds"), false);
                });
            }
            if (args.contractPixels && args.contractPixels > 0) {
                setStep("contract_selection");
                run(c("Cntc"), function (d) {
                    d.putUnitDouble(c("By  "), c("#Pxl"), args.contractPixels);
                    d.putBoolean(s("selectionModifyEffectAtCanvasBounds"), false);
                });
            }
            setStep("select_placed_layer");
            selectLayerById(placedId);
            setStep("reveal_mask");
            revealSelectionMask();
            if (args.feather && args.feather > 0) {
                setStep("feather_mask");
                setLayerMaskFeather(args.feather);
            }
            try { deselectAll(); } catch (eD2) {}
        } else if (args.maskMode === "selection") {
            setStep("select_placed_layer");
            selectLayerById(placedId);
            setStep("load_layer_selection");
            selectLayerPixels();
            if (args.feather && args.feather > 0) {
                setStep("contract_selection");
                var sb = selectionBounds(doc);
                var minDim = sb ? Math.min(sb[2] - sb[0], sb[3] - sb[1]) : Math.min(args.bounds[2] - args.bounds[0], args.bounds[3] - args.bounds[1]);
                var contractBy = Math.min(args.feather * 2, Math.floor(minDim * 0.45));
                if (contractBy >= 1) {
                    run(c("Cntc"), function (d) {
                        d.putUnitDouble(c("By  "), c("#Pxl"), contractBy);
                        d.putBoolean(s("selectionModifyEffectAtCanvasBounds"), false);
                    });
                }
            }
            setStep("reveal_mask");
            revealSelectionMask();
            if (args.feather && args.feather > 0) {
                setStep("feather_mask");
                setLayerMaskFeather(args.feather);
            }
            try { deselectAll(); } catch (eD3) {}
        } else if (args.clearSelection !== false) {
            try { deselectAll(); } catch (eD4) {}
        }

        setStep("finalize_layer");
        selectLayerById(placedId);
        if (args.layerName) {
            try { doc.activeLayer.name = args.layerName; } catch (eNm) {}
        }
        if (args.layerColor && args.layerColor !== "none") {
            try { setLayerLabelColor(args.layerColor); } catch (eCol) {}
        }
        if (args.replaceLayerId && args.replaceLayerId !== placedId) {
            try { deleteLayerById(args.replaceLayerId); } catch (eDel) {}
            try { selectLayerById(placedId); } catch (eResel) {}
        }
        setStep("read_result");
        return {
            layerId: placedId,
            layerName: doc.activeLayer.name,
            nativeWidth: info.nativeWidth || args.size[0],
            nativeHeight: info.nativeHeight || args.size[1],
            rect: info.rect
        };
    }

    // 一步导入整组分层图层：单次 suspendHistory 内建组、批量置入对齐、改名、混色、入组，单步撤销且零中间状态回传。
    function placeLayerStackSteps(doc, args) {
        setStep("validate_doc");
        if (args.checkDocSize && (px(doc.width) !== args.expectedDocWidth || px(doc.height) !== args.expectedDocHeight)) {
            throw new Error("原文档尺寸已改变，无法按原位置导入图层");
        }
        var items = args.layers || [];
        if (!items.length) throw new Error("Invalid layer stack");
        setStep("create_group");
        var groupName = String(args.groupName || "图层分离");
        var group = doc.layerSets.add();
        group.name = groupName;
        group.blendMode = BlendMode.NORMAL;

        var targetArtboard = null;
        if (args.artboardId) {
            try {
                var ab = findLayerObjById(doc, args.artboardId);
                if (ab && ab.typename === "LayerSet") {
                    group.move(ab, ElementPlacement.INSIDE);
                    targetArtboard = ab;
                }
            } catch (eAb) {}
        }

        var prevLayer = null;
        for (var i = 0; i < items.length; i++) {
            var item = items[i];
            if (targetArtboard) {
                try { selectLayerById(targetArtboard.id); } catch (eSelAb) {}
            } else if (prevLayer) {
                try { selectLayerById(prevLayer.id); } catch (eSelPrev) {}
            } else {
                try { selectLayerById(group.id); } catch (eSelGrp) {}
            }
            var info = placeFile(doc, item.path, item.size, item.bounds, item.fitMode || "exact", "place_file");
            setStep("verify_layer_size");
            if (item.expectedNativeWidth > 0 && item.expectedNativeHeight > 0) {
                var nw = Math.round(info.nativeWidth || item.size[0]);
                var nh = Math.round(info.nativeHeight || item.size[1]);
                if (nw !== item.expectedNativeWidth || nh !== item.expectedNativeHeight) {
                    throw new Error("图层 " + i + " 的实际尺寸与返回数据不一致");
                }
            }
            setStep("read_layer_id");
            var lyr = doc.activeLayer;
            var placedId = activeLayerId();
            if (item.name) {
                try { lyr.name = String(item.name); } catch (eNm) {}
            }
            if (item.blendMode && item.blendMode !== "normal") {
                try { lyr.blendMode = toExtendScriptBlendMode(item.blendMode); } catch (eBm) {}
            } else {
                try { lyr.blendMode = BlendMode.NORMAL; } catch (eBm0) {}
            }
            if (typeof item.opacity === "number") {
                try { lyr.opacity = Math.max(0, Math.min(100, item.opacity)); } catch (eOp) {}
            }
            if (item.visible === false) {
                try { lyr.visible = false; } catch (eVis) {}
            }
            if (prevLayer) {
                try {
                    lyr.move(prevLayer, ElementPlacement.PLACEBEFORE);
                } catch (eMv1) {
                    lyr.move(group, ElementPlacement.INSIDE);
                }
            } else {
                try { lyr.move(group, ElementPlacement.INSIDE); } catch (eMv0) {}
            }
            if (item.maskPath) {
                var mb = item.maskBounds || item.bounds;
                var ms = item.maskSize || [Math.max(1, Math.round(mb[2] - mb[0])), Math.max(1, Math.round(mb[3] - mb[1]))];
                setStep("select_placed_layer");
                selectLayerById(placedId);
                loadSelectionFromAlphaFile(doc, item.maskPath, ms, mb);
                setStep("select_placed_layer");
                selectLayerById(placedId);
                setStep("reveal_mask");
                revealSelectionMask();
                try { deselectAll(); } catch (eDm) {}
            }
            prevLayer = lyr;
        }
        try { deselectAll(); } catch (eFin) {}
        return { groupId: group.id, count: items.length };
    }

    function selectHistoryById(hid) {
        if (!hid || hid <= 0) return false;
        try {
            run(s("select"), function (d) {
                var ref = new ActionReference();
                ref.putIdentifier(c("HstS"), hid);
                d.putReference(c("null"), ref);
            });
            return true;
        } catch (eH) {
            return false;
        }
    }

    function placeLayerStack(args) {
        return inPixels(function () {
            setStep("find_doc");
            var prev = app.activeDocument;
            var doc = args.documentId ? findDocument(args.documentId) : app.activeDocument;
            if (!doc) throw new Error("原文档已关闭，无法导入图层");
            if (app.activeDocument !== doc) app.activeDocument = doc;
            var preHistId = 0;
            try { preHistId = historyId(); } catch (ePreH) {}
            var job = $.global.henjiJob = { run: function () { this.result = placeLayerStackSteps(doc, args); } };
            try {
                doc.suspendHistory(args.groupName || "图层分离", "$.global.henjiJob.run()");
                var res = job.result;
                if (prev && prev.id !== doc.id) {
                    try { app.activeDocument = prev; } catch (eP) {}
                }
                setStep("read_state");
                res.state = fullState();
                return res;
            } catch (eStack) {
                if (preHistId > 0) {
                    try {
                        if (historyId() !== preHistId) selectHistoryById(preHistId);
                    } catch (eRb) {}
                }
                throw eStack;
            } finally {
                delete $.global.henjiJob;
                if (prev && prev.id !== doc.id) {
                    try { app.activeDocument = prev; } catch (ePF) {}
                }
            }
        });
    }

    function placeCompound(args) {
        return inPixels(function () {
            setStep("find_doc");
            var prev = app.activeDocument;
            var doc = args.documentId ? findDocument(args.documentId) : app.activeDocument;
            if (!doc) throw new Error("没有打开的文档");
            if (app.activeDocument !== doc) app.activeDocument = doc;
            var preHistId = 0;
            try { preHistId = historyId(); } catch (ePreH) {}
            var job = $.global.henjiJob = { run: function () { this.result = placeCompoundSteps(doc, args); } };
            var failed = false;
            try {
                doc.suspendHistory(args.historyName || args.layerName || "痕迹 AI", "$.global.henjiJob.run()");
                var res = job.result;
                if (args.restorePreviousDoc && prev && prev.id !== doc.id) {
                    try { app.activeDocument = prev; } catch (eP) {}
                }
                setStep("read_state");
                res.state = fullState();
                return res;
            } catch (eComp) {
                failed = true;
                if (preHistId > 0) {
                    try {
                        if (historyId() !== preHistId) selectHistoryById(preHistId);
                    } catch (eRb) {}
                }
                throw eComp;
            } finally {
                delete $.global.henjiJob;
                if ((failed || args.restorePreviousDoc) && prev && prev.id !== doc.id) {
                    try { app.activeDocument = prev; } catch (ePF) {}
                }
            }
        });
    }

    function findLayerObjById(container, targetId) {
        var layers = container.layers;
        for (var i = 0; i < layers.length; i++) {
            var lyr = layers[i];
            if (lyr.id === targetId) return lyr;
            if (lyr.typename === "LayerSet") {
                var nested = findLayerObjById(lyr, targetId);
                if (nested) return nested;
            }
        }
        return null;
    }

    function toExtendScriptAnchor(name) {
        var key = String(name || "middleCenter").toLowerCase().replace(/[^a-z]/g, "");
        if (key === "topleft") return AnchorPosition.TOPLEFT;
        if (key === "topcenter") return AnchorPosition.TOPCENTER;
        if (key === "topright") return AnchorPosition.TOPRIGHT;
        if (key === "middleleft") return AnchorPosition.MIDDLELEFT;
        if (key === "middleright") return AnchorPosition.MIDDLERIGHT;
        if (key === "bottomleft") return AnchorPosition.BOTTOMLEFT;
        if (key === "bottomcenter") return AnchorPosition.BOTTOMCENTER;
        if (key === "bottomright") return AnchorPosition.BOTTOMRIGHT;
        return AnchorPosition.MIDDLECENTER;
    }

    function toExtendScriptPlacement(name) {
        var key = String(name || "placeBefore").toLowerCase();
        if (key === "placeafter") return ElementPlacement.PLACEAFTER;
        if (key === "placeinside" || key === "inside") return ElementPlacement.INSIDE;
        return ElementPlacement.PLACEBEFORE;
    }

    function domOp(args) {
        var op = args.op;
        if (op === "activateDocument") {
            var d = findDocument(args.documentId);
            app.activeDocument = d;
            return { ok: true, state: fullState() };
        }
        if (op === "createDocument") {
            return inPixels(function () {
                var w = Math.max(1, Math.round(args.width || 1024));
                var h = Math.max(1, Math.round(args.height || 1024));
                var res = args.resolution || 72;
                var name = args.name || "Untitled";
                var mode = NewDocumentMode.RGB;
                var modeStr = String(args.mode || "rgb").toLowerCase();
                if (modeStr.indexOf("cmyk") >= 0) mode = NewDocumentMode.CMYK;
                else if (modeStr.indexOf("gray") >= 0) mode = NewDocumentMode.GRAYSCALE;
                var fill = DocumentFill.TRANSPARENT;
                var fillStr = String(args.fill || "transparent").toLowerCase();
                if (fillStr === "white") fill = DocumentFill.WHITE;
                else if (fillStr === "backgroundcolor") fill = DocumentFill.BACKGROUNDCOLOR;
                var doc = args.profile
                    ? app.documents.add(UnitValue(w, "px"), UnitValue(h, "px"), res, name, mode, fill, 1, BitsPerChannelType.EIGHT, String(args.profile))
                    : app.documents.add(UnitValue(w, "px"), UnitValue(h, "px"), res, name, mode, fill);
                return { documentId: doc.id, state: fullState() };
            });
        }
        if (op === "openDocument") {
            var opened = app.open(new File(args.path));
            return { documentId: opened.id, state: fullState() };
        }
        if (op === "duplicateDocument") {
            var src = findDocument(args.documentId);
            var dup = src.duplicate(args.name || (src.name + " copy"), Boolean(args.merge));
            return { documentId: dup.id, state: fullState() };
        }
        if (op === "closeDocument") {
            var cd = findDocument(args.documentId);
            cd.close(SaveOptions.DONOTSAVECHANGES);
            return { ok: true, state: fullState() };
        }
        if (op === "cropDocument") {
            return inPixels(function () {
                var doc = findDocument(args.documentId);
                if (app.activeDocument !== doc) app.activeDocument = doc;
                doc.crop([args.left, args.top, args.right, args.bottom]);
                return { ok: true, state: fullState() };
            });
        }
        if (op === "resizeDocument") {
            return inPixels(function () {
                var doc = findDocument(args.documentId);
                if (app.activeDocument !== doc) app.activeDocument = doc;
                doc.resizeImage(UnitValue(args.width, "px"), UnitValue(args.height, "px"), null, ResampleMethod.BICUBICAUTOMATIC);
                return { ok: true, state: fullState() };
            });
        }
        if (op === "flattenDocument") {
            var fdoc = findDocument(args.documentId);
            if (app.activeDocument !== fdoc) app.activeDocument = fdoc;
            fdoc.flatten();
            return { ok: true, state: fullState() };
        }
        if (op === "changeMode") {
            var mdoc = findDocument(args.documentId);
            if (app.activeDocument !== mdoc) app.activeDocument = mdoc;
            if (args.mode === "RGB" || args.mode === "rgb") mdoc.changeMode(ChangeMode.RGB);
            else if (args.mode === "GRAYSCALE" || args.mode === "grayscale") mdoc.changeMode(ChangeMode.GRAYSCALE);
            else if (args.mode === "CMYK" || args.mode === "cmyk") mdoc.changeMode(ChangeMode.CMYK);
            return { ok: true, state: fullState() };
        }
        if (op === "setBitsPerChannel") {
            var bdoc = findDocument(args.documentId);
            if (app.activeDocument !== bdoc) app.activeDocument = bdoc;
            if (args.depth === 8) bdoc.bitsPerChannel = BitsPerChannelType.EIGHT;
            else if (args.depth === 16) bdoc.bitsPerChannel = BitsPerChannelType.SIXTEEN;
            else if (args.depth === 32) bdoc.bitsPerChannel = BitsPerChannelType.THIRTYTWO;
            return { ok: true, state: fullState() };
        }
        if (op === "convertProfile") {
            var pdoc = findDocument(args.documentId);
            if (app.activeDocument !== pdoc) app.activeDocument = pdoc;
            try {
                pdoc.convertProfile(args.profile || "sRGB IEC61966-2.1", Intent.RELATIVECOLORIMETRIC, true, true);
            } catch (eConv) {}
            return { ok: true, state: fullState() };
        }
        if (op === "layerDelete") {
            var ldoc = findDocument(args.documentId);
            if (app.activeDocument !== ldoc) app.activeDocument = ldoc;
            deleteLayerById(args.layerId);
            return { ok: true, state: fullState() };
        }
        if (op === "layerSetProps") {
            var sdoc = findDocument(args.documentId);
            if (app.activeDocument !== sdoc) app.activeDocument = sdoc;
            selectLayerById(args.layerId);
            if (args.name !== undefined) sdoc.activeLayer.name = String(args.name);
            if (args.visible !== undefined) sdoc.activeLayer.visible = Boolean(args.visible);
            if (args.opacity !== undefined) sdoc.activeLayer.opacity = Number(args.opacity);
            if (args.blendMode !== undefined) sdoc.activeLayer.blendMode = toExtendScriptBlendMode(args.blendMode);
            return { ok: true, state: fullState() };
        }
        if (op === "createPixelLayer") {
            var pldoc = findDocument(args.documentId);
            if (app.activeDocument !== pldoc) app.activeDocument = pldoc;
            var newLyr = pldoc.artLayers.add();
            if (args.name) newLyr.name = String(args.name);
            if (args.opacity !== undefined) newLyr.opacity = Number(args.opacity);
            if (args.blendMode !== undefined) newLyr.blendMode = toExtendScriptBlendMode(args.blendMode);
            return { layerId: newLyr.id, state: fullState() };
        }
        if (op === "createLayerGroup") {
            var gdoc = findDocument(args.documentId);
            if (app.activeDocument !== gdoc) app.activeDocument = gdoc;
            var newGrp = gdoc.layerSets.add();
            if (args.name) newGrp.name = String(args.name);
            return { layerId: newGrp.id, state: fullState() };
        }
        if (op === "layerMove") {
            var mvdoc = findDocument(args.documentId);
            if (app.activeDocument !== mvdoc) app.activeDocument = mvdoc;
            var srcObj = findLayerObjById(mvdoc, args.layerId);
            var dstObj = findLayerObjById(mvdoc, args.targetLayerId);
            if (!srcObj || !dstObj) throw new Error("Layer not found for move");
            srcObj.move(dstObj, toExtendScriptPlacement(args.placement));
            return { ok: true, state: fullState() };
        }
        if (op === "layerDuplicate") {
            var dldoc = findDocument(args.documentId);
            if (app.activeDocument !== dldoc) app.activeDocument = dldoc;
            var origObj = findLayerObjById(dldoc, args.layerId);
            if (!origObj) throw new Error("Layer not found for duplicate");
            var dupObj;
            if (args.targetDocumentId && args.targetDocumentId !== dldoc.id) {
                var targetDoc = findDocument(args.targetDocumentId);
                dupObj = origObj.duplicate(targetDoc, ElementPlacement.PLACEATBEGINNING);
                app.activeDocument = targetDoc;
            } else {
                dupObj = origObj.duplicate();
            }
            return { layerId: dupObj.id, state: fullState() };
        }
        if (op === "layerScale") {
            return inPixels(function () {
                var scdoc = findDocument(args.documentId);
                if (app.activeDocument !== scdoc) app.activeDocument = scdoc;
                selectLayerById(args.layerId);
                scdoc.activeLayer.resize(Number(args.pctX || 100), Number(args.pctY || 100), toExtendScriptAnchor(args.anchor));
                return { ok: true, state: fullState() };
            });
        }
        if (op === "layerTranslate") {
            return inPixels(function () {
                var trdoc = findDocument(args.documentId);
                if (app.activeDocument !== trdoc) app.activeDocument = trdoc;
                selectLayerById(args.layerId);
                trdoc.activeLayer.translate(UnitValue(Number(args.dx || 0), "px"), UnitValue(Number(args.dy || 0), "px"));
                return { ok: true, state: fullState() };
            });
        }
        if (op === "selectionLoadFromLayer") {
            var sldoc = findDocument(args.documentId);
            if (app.activeDocument !== sldoc) app.activeDocument = sldoc;
            selectLayerById(args.layerId);
            selectLayerPixels();
            return { ok: true, state: fullState() };
        }
        if (op === "selectionExpand") {
            var sedoc = findDocument(args.documentId);
            if (app.activeDocument !== sedoc) app.activeDocument = sedoc;
            run(c("Expn"), function (d) {
                d.putUnitDouble(c("By  "), c("#Pxl"), Number(args.by || 0));
                d.putBoolean(s("selectionModifyEffectAtCanvasBounds"), Boolean(args.effectAtBounds));
            });
            return { ok: true, state: fullState() };
        }
        if (op === "selectionContract") {
            var scndoc = findDocument(args.documentId);
            if (app.activeDocument !== scndoc) app.activeDocument = scndoc;
            run(c("Cntc"), function (d) {
                d.putUnitDouble(c("By  "), c("#Pxl"), Number(args.by || 0));
                d.putBoolean(s("selectionModifyEffectAtCanvasBounds"), Boolean(args.effectAtBounds));
            });
            return { ok: true, state: fullState() };
        }
        if (op === "selectionSmooth") {
            var smdoc = findDocument(args.documentId);
            if (app.activeDocument !== smdoc) app.activeDocument = smdoc;
            run(s("smooth"), function (d) {
                d.putUnitDouble(s("radius"), c("#Pxl"), Number(args.radius || 0));
                d.putBoolean(s("selectionModifyEffectAtCanvasBounds"), Boolean(args.effectAtBounds));
            });
            return { ok: true, state: fullState() };
        }
        if (op === "selectionSelectAll") {
            var sadoc = findDocument(args.documentId);
            if (app.activeDocument !== sadoc) app.activeDocument = sadoc;
            sadoc.selection.selectAll();
            return { ok: true, state: fullState() };
        }
        if (op === "selectionDeselect") {
            var ddoc = findDocument(args.documentId);
            if (app.activeDocument !== ddoc) app.activeDocument = ddoc;
            try { deselectAll(); } catch (eDs) {}
            return { ok: true, state: fullState() };
        }
        if (op === "setForegroundColor") {
            var fg = new SolidColor();
            fg.rgb.red = Math.max(0, Math.min(255, Number(args.red || 0)));
            fg.rgb.green = Math.max(0, Math.min(255, Number(args.green || 0)));
            fg.rgb.blue = Math.max(0, Math.min(255, Number(args.blue || 0)));
            app.foregroundColor = fg;
            return { ok: true };
        }
        if (op === "saveAsPng") {
            var spdoc = findDocument(args.documentId);
            if (app.activeDocument !== spdoc) app.activeDocument = spdoc;
            var pngOpt = new PNGSaveOptions();
            pngOpt.compression = 1;
            spdoc.saveAs(new File(args.path), pngOpt, Boolean(args.asCopy), Extension.LOWERCASE);
            return { ok: true };
        }
        if (op === "historyMark") {
            var hdoc = findDocument(args.documentId);
            if (app.activeDocument !== hdoc) app.activeDocument = hdoc;
            var hinfo = readDocHistoryInfo(hdoc);
            return { historyIndex: hinfo.activeIndex, historyId: historyId() };
        }
        if (op === "historyRollback") {
            var rdoc = findDocument(args.documentId);
            if (app.activeDocument !== rdoc) app.activeDocument = rdoc;
            var rolledById = args.historyId ? selectHistoryById(Number(args.historyId)) : false;
            if (!rolledById) {
                var targetIdx = Number(args.historyIndex);
                if (targetIdx >= 0 && targetIdx < rdoc.historyStates.length) {
                    rdoc.activeHistoryState = rdoc.historyStates[targetIdx];
                }
            }
            return { ok: true, state: fullState() };
        }
        if (op === "putSelectionFromFile") {
            return inPixels(function () {
                setStep("find_doc");
                var doc = findDocument(args.documentId);
                if (app.activeDocument !== doc) app.activeDocument = doc;
                var job = $.global.henjiJob = {
                    run: function () {
                        loadSelectionFromAlphaFile(doc, args.maskPath, args.maskSize, args.bounds);
                    }
                };
                try {
                    doc.suspendHistory(args.commandName || "恢复选区", "$.global.henjiJob.run()");
                } finally { delete $.global.henjiJob; }
                setStep("read_state");
                return { ok: true, state: fullState() };
            });
        }
        if (op === "putLayerMaskFromFile") {
            return inPixels(function () {
                setStep("find_doc");
                var doc = findDocument(args.documentId);
                if (app.activeDocument !== doc) app.activeDocument = doc;
                var job = $.global.henjiJob = {
                    run: function () {
                        setStep("save_selection");
                        var saved = selectionBounds(doc) ? saveSelection(doc) : null;
                        try {
                            // 先选中目标图层，确保临时蒙版图层落在同一画板内而非其他画板。
                            try { selectLayerById(args.layerId); } catch (ePreSel) {}
                            loadSelectionFromAlphaFile(doc, args.maskPath, args.maskSize, args.bounds);
                            setStep("select_target_layer");
                            selectLayerById(args.layerId);
                            // 若图层已有蒙版先删旧蒙版再新建
                            setStep("delete_old_mask");
                            try {
                                run(s("delete"), function (d) {
                                    var ref = new ActionReference();
                                    ref.putEnumerated(c("Chnl"), c("Chnl"), c("Msk "));
                                    d.putReference(c("null"), ref);
                                });
                            } catch (eNoMask) {}
                            setStep("reveal_mask");
                            revealSelectionMask();
                            try { deselectAll(); } catch (eDs2) {}
                        } finally {
                            if (saved) {
                                try { doc.selection.load(saved); } catch (eLd) {}
                                try { saved.remove(); } catch (eRm) {}
                            }
                        }
                    }
                };
                try {
                    doc.suspendHistory(args.commandName || "更新图层蒙版", "$.global.henjiJob.run()");
                } finally { delete $.global.henjiJob; }
                setStep("read_state");
                return { ok: true, state: fullState() };
            });
        }
        throw new Error("Unsupported domOp: " + op);
    }

    var api = {
        state: state,
        fullState: fullState,
        getLayers: getLayers,
        batchPlay: batchPlay,
        capture: capture,
        capturePixels: capturePixels,
        captureLayerThumbnails: captureLayerThumbnails,
        captureSingleLayerPixels: captureSingleLayerPixels,
        exportSingleLayerFast: exportSingleLayerFast,
        captureLayerPng: captureLayerPng,
        place: place,
        placeCompound: placeCompound,
        placeLayerStack: placeLayerStack,
        domOp: domOp
    };
    return {
        call: function (name, args) {
            var dialogs = app.displayDialogs;
            app.displayDialogs = DialogModes.NO;
            currentStep = "";
            currentStepLine = 0;
            try { return encode({ ok: api[name](args) }); } catch (e) {
                var errLine = currentStepLine > 0 ? currentStepLine : e.line;
                var errPayload = {
                    error: String(e.message || e),
                    line: errLine,
                    psVersion: readPsVersion()
                };
                if (currentStep) errPayload.step = currentStep;
                return encode(errPayload);
            } finally {
                currentStep = "";
                currentStepLine = 0;
                app.displayDialogs = dialogs;
            }
        }
    };
})();
"ready"
