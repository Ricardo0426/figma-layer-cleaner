// 图层清理 - Figma Plugin (ES2019 compatible, no bundler needed)
figma.showUI(__html__, { width: 340, height: 590, themeColors: true });

var alphaCache = {};
var alphaSeq = 0;
var pendingAlpha = {};
var compareSeq = 0;
var pendingCompare = {};

function postSelectionInfo() {
  figma.ui.postMessage({
    type: 'selection-info',
    count: figma.currentPage.selection.length,
    pageName: figma.currentPage.name
  });
}

figma.on('selectionchange', postSelectionInfo);
figma.on('currentpagechange', postSelectionInfo);

// --- Geometry & Transform Helpers ---

function cloneData(val) {
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(cloneData);
  var out = {};
  var keys = Object.keys(val);
  for (var i = 0; i < keys.length; i++) {
    out[keys[i]] = cloneData(val[keys[i]]);
  }
  return out;
}

function cloneWithoutBoundVars(val) {
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(cloneWithoutBoundVars);
  var out = {};
  var keys = Object.keys(val);
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i];
    if (k === 'boundVariables') continue;
    if (val[k] === undefined) continue;
    out[k] = cloneWithoutBoundVars(val[k]);
  }
  return out;
}

function sanitizePaints(paints) {
  if (!Array.isArray(paints)) return [];
  return paints.map(cloneWithoutBoundVars);
}

function sanitizeEffects(effects) {
  if (!Array.isArray(effects)) return [];
  return effects.map(cloneWithoutBoundVars);
}

async function preparePaints(paints) {
  var clean = sanitizePaints(paints);
  var hasVarsApi =
    typeof figma !== 'undefined' &&
    figma.variables &&
    typeof figma.variables.getVariableByIdAsync === 'function' &&
    typeof figma.variables.setBoundVariableForPaint === 'function';
  if (!hasVarsApi || !Array.isArray(paints)) return clean;

  for (var i = 0; i < paints.length; i++) {
    var srcPaint = paints[i];
    var bv = srcPaint && srcPaint.boundVariables;
    if (!bv || typeof bv !== 'object') continue;
    var fields = Object.keys(bv);
    for (var j = 0; j < fields.length; j++) {
      var field = fields[j];
      var alias = bv[field];
      if (!alias || !alias.id) continue;
      try {
        var variable = await figma.variables.getVariableByIdAsync(alias.id);
        if (variable) {
          clean[i] = figma.variables.setBoundVariableForPaint(clean[i], field, variable);
        }
      } catch (e) {}
    }
  }
  return clean;
}

async function prepareEffects(effects) {
  var clean = sanitizeEffects(effects);
  var hasVarsApi =
    typeof figma !== 'undefined' &&
    figma.variables &&
    typeof figma.variables.getVariableByIdAsync === 'function' &&
    typeof figma.variables.setBoundVariableForEffect === 'function';
  if (!hasVarsApi || !Array.isArray(effects)) return clean;

  for (var i = 0; i < effects.length; i++) {
    var srcEff = effects[i];
    var bv = srcEff && srcEff.boundVariables;
    if (!bv || typeof bv !== 'object') continue;
    var fields = Object.keys(bv);
    for (var j = 0; j < fields.length; j++) {
      var field = fields[j];
      var alias = bv[field];
      if (!alias || !alias.id) continue;
      try {
        var variable = await figma.variables.getVariableByIdAsync(alias.id);
        if (variable) {
          clean[i] = figma.variables.setBoundVariableForEffect(clean[i], field, variable);
        }
      } catch (e) {}
    }
  }
  return clean;
}

async function copyNodeBoundVariables(src, dst, fields) {
  if (!src || !dst || !src.boundVariables || typeof dst.setBoundVariable !== 'function') return;
  var hasVarsApi =
    typeof figma !== 'undefined' &&
    figma.variables &&
    typeof figma.variables.getVariableByIdAsync === 'function';
  if (!hasVarsApi) return;

  for (var i = 0; i < fields.length; i++) {
    var field = fields[i];
    var alias = src.boundVariables[field];
    if (!alias || Array.isArray(alias) || !alias.id) continue;
    try {
      var variable = await figma.variables.getVariableByIdAsync(alias.id);
      if (variable) {
        dst.setBoundVariable(field, variable);
      }
    } catch (e) {}
  }
}

function getBox(node) {
  if (node && node.absoluteBoundingBox) {
    return node.absoluteBoundingBox;
  }
  return {
    x: typeof node.x === 'number' ? node.x : 0,
    y: typeof node.y === 'number' ? node.y : 0,
    width: typeof node.width === 'number' ? node.width : 0,
    height: typeof node.height === 'number' ? node.height : 0
  };
}

function boxCovers(outer, inner, tol) {
  if (!outer || !inner) return false;
  return (
    outer.x <= inner.x + tol &&
    outer.y <= inner.y + tol &&
    outer.x + outer.width >= inner.x + inner.width - tol &&
    outer.y + outer.height >= inner.y + inner.height - tol
  );
}

function multiplyTransform(a, b) {
  return [
    [
      a[0][0] * b[0][0] + a[0][1] * b[1][0],
      a[0][0] * b[0][1] + a[0][1] * b[1][1],
      a[0][0] * b[0][2] + a[0][1] * b[1][2] + a[0][2]
    ],
    [
      a[1][0] * b[0][0] + a[1][1] * b[1][0],
      a[1][0] * b[0][1] + a[1][1] * b[1][1],
      a[1][0] * b[0][2] + a[1][1] * b[1][2] + a[1][2]
    ]
  ];
}

function isUnrotatedIdentityScale(t) {
  return (
    Math.abs(t[0][0] - 1) < 1e-5 &&
    Math.abs(t[0][1]) < 1e-5 &&
    Math.abs(t[1][0]) < 1e-5 &&
    Math.abs(t[1][1] - 1) < 1e-5
  );
}

function hasCornerRadius(node) {
  if (node.cornerRadius === figma.mixed) {
    return (
      (node.topLeftRadius || 0) > 0 ||
      (node.topRightRadius || 0) > 0 ||
      (node.bottomLeftRadius || 0) > 0 ||
      (node.bottomRightRadius || 0) > 0
    );
  }
  return typeof node.cornerRadius === 'number' && node.cornerRadius > 0;
}

function copyCornerRadius(src, dst) {
  try {
    if (src.cornerRadius === figma.mixed) {
      if (typeof src.topLeftRadius === 'number') dst.topLeftRadius = src.topLeftRadius;
      if (typeof src.topRightRadius === 'number') dst.topRightRadius = src.topRightRadius;
      if (typeof src.bottomLeftRadius === 'number') dst.bottomLeftRadius = src.bottomLeftRadius;
      if (typeof src.bottomRightRadius === 'number') dst.bottomRightRadius = src.bottomRightRadius;
    } else if (typeof src.cornerRadius === 'number') {
      dst.cornerRadius = src.cornerRadius;
    }
    if (typeof src.cornerSmoothing === 'number') {
      dst.cornerSmoothing = src.cornerSmoothing;
    }
  } catch (e) {}
}

async function copyFillProps(src, dst) {
  if (src.fills !== figma.mixed && Array.isArray(src.fills)) {
    var preparedFills = await preparePaints(src.fills);
    try {
      dst.fills = preparedFills;
    } catch (e1) {
      try {
        if (typeof dst.setFillsAsync === 'function') {
          await dst.setFillsAsync(preparedFills);
        } else {
          dst.fills = sanitizePaints(src.fills);
        }
      } catch (e2) {
        try {
          dst.fills = sanitizePaints(src.fills);
        } catch (e3) {}
      }
    }
  }
  if (src.fillStyleId && src.fillStyleId !== figma.mixed && typeof src.fillStyleId === 'string') {
    try {
      if (typeof dst.setFillStyleIdAsync === 'function') {
        await dst.setFillStyleIdAsync(src.fillStyleId);
      } else {
        dst.fillStyleId = src.fillStyleId;
      }
    } catch (e4) {}
  }
}

async function copyStrokeProps(src, dst) {
  if (Array.isArray(src.strokes)) {
    var preparedStrokes = await preparePaints(src.strokes);
    try {
      dst.strokes = preparedStrokes;
    } catch (e1) {
      try {
        if (typeof dst.setStrokesAsync === 'function') {
          await dst.setStrokesAsync(preparedStrokes);
        } else {
          dst.strokes = sanitizePaints(src.strokes);
        }
      } catch (e2) {
        try {
          dst.strokes = sanitizePaints(src.strokes);
        } catch (e3) {}
      }
    }
  }
  if (src.strokeStyleId && src.strokeStyleId !== figma.mixed && typeof src.strokeStyleId === 'string') {
    try {
      if (typeof dst.setStrokeStyleIdAsync === 'function') {
        await dst.setStrokeStyleIdAsync(src.strokeStyleId);
      } else {
        dst.strokeStyleId = src.strokeStyleId;
      }
    } catch (e4) {}
  }
  try {
    if (src.strokeWeight === figma.mixed) {
      if (typeof src.strokeTopWeight === 'number') dst.strokeTopWeight = src.strokeTopWeight;
      if (typeof src.strokeRightWeight === 'number') dst.strokeRightWeight = src.strokeRightWeight;
      if (typeof src.strokeBottomWeight === 'number') dst.strokeBottomWeight = src.strokeBottomWeight;
      if (typeof src.strokeLeftWeight === 'number') dst.strokeLeftWeight = src.strokeLeftWeight;
    } else if (typeof src.strokeWeight === 'number') {
      dst.strokeWeight = src.strokeWeight;
    }
  } catch (eW) {}
  try {
    if (src.strokeAlign && src.strokeAlign !== figma.mixed) dst.strokeAlign = src.strokeAlign;
  } catch (eA) {}
  try {
    if (src.strokeJoin && src.strokeJoin !== figma.mixed) dst.strokeJoin = src.strokeJoin;
  } catch (eJ) {}
  try {
    if (src.strokeCap && src.strokeCap !== figma.mixed) dst.strokeCap = src.strokeCap;
  } catch (eCap) {}
  try {
    if (typeof src.strokeMiterLimit === 'number') dst.strokeMiterLimit = src.strokeMiterLimit;
  } catch (eM) {}
  try {
    if (Array.isArray(src.dashPattern)) dst.dashPattern = src.dashPattern.slice();
  } catch (eD) {}
  await copyNodeBoundVariables(src, dst, [
    'strokeWeight',
    'strokeTopWeight',
    'strokeRightWeight',
    'strokeBottomWeight',
    'strokeLeftWeight'
  ]);
}

async function copyEffectProps(src, dst) {
  if (Array.isArray(src.effects)) {
    var preparedEffects = await prepareEffects(src.effects);
    try {
      dst.effects = preparedEffects;
    } catch (e1) {
      var cleanEffects = sanitizeEffects(src.effects);
      var accepted = [];
      for (var i = 0; i < preparedEffects.length; i++) {
        try {
          var candPrepared = accepted.concat([preparedEffects[i]]);
          dst.effects = candPrepared;
          accepted = candPrepared;
        } catch (e2) {
          try {
            var candClean = accepted.concat([cleanEffects[i]]);
            dst.effects = candClean;
            accepted = candClean;
          } catch (e3) {}
        }
      }
      if (accepted.length === 0) {
        try {
          dst.effects = cleanEffects;
        } catch (e4) {}
      }
    }
  }
  if (src.effectStyleId && src.effectStyleId !== figma.mixed && typeof src.effectStyleId === 'string') {
    try {
      if (typeof dst.setEffectStyleIdAsync === 'function') {
        await dst.setEffectStyleIdAsync(src.effectStyleId);
      } else {
        dst.effectStyleId = src.effectStyleId;
      }
    } catch (e5) {}
  }
}

async function copyVisualProps(src, dst) {
  dst.name = src.name;
  dst.visible = src.visible;
  if (typeof src.opacity === 'number') dst.opacity = src.opacity;
  if (src.blendMode) dst.blendMode = src.blendMode;
  await copyFillProps(src, dst);
  await copyStrokeProps(src, dst);
  await copyEffectProps(src, dst);
  try {
    if (src.constraints) dst.constraints = cloneData(src.constraints);
  } catch (eC) {}
  copyCornerRadius(src, dst);
  if (src.isMask) {
    dst.isMask = true;
    if (src.maskType) dst.maskType = src.maskType;
  }
  await copyNodeBoundVariables(src, dst, [
    'opacity',
    'topLeftRadius',
    'topRightRadius',
    'bottomLeftRadius',
    'bottomRightRadius'
  ]);
}

// --- Scope & Hidden Inspection ---

function resolveTargets(scope) {
  if (scope === 'selection') {
    return figma.currentPage.selection.slice();
  }
  return figma.currentPage.children.slice();
}

function isAllHidden(node) {
  if (!node.visible) return true;
  if (node.type === 'GROUP' && Array.isArray(node.children) && node.children.length > 0) {
    for (var i = 0; i < node.children.length; i++) {
      if (!isAllHidden(node.children[i])) return false;
    }
    return true;
  }
  return false;
}

function collectHiddenNodes(nodes, out) {
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i];
    if (isAllHidden(n)) {
      out.push(n);
    } else if (Array.isArray(n.children)) {
      collectHiddenNodes(n.children, out);
    }
  }
}

// --- Alpha Check Helper (JPEG fast-path + UI canvas fallback) ---

function isJpeg(bytes) {
  return bytes && bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8;
}

function checkImageAlphaViaUI(imageHash, bytes) {
  return new Promise(function (resolve) {
    var id = ++alphaSeq;
    var timer = setTimeout(function () {
      if (pendingAlpha[id]) {
        delete pendingAlpha[id];
        resolve({ isOpaque: false, width: 0, height: 0 });
      }
    }, 8000);
    pendingAlpha[id] = function (res) {
      clearTimeout(timer);
      resolve(res);
    };
    figma.ui.postMessage({
      type: 'check-alpha',
      id: id,
      imageHash: imageHash,
      bytes: bytes
    });
  });
}

async function getImageAlphaInfo(imageHash) {
  if (!imageHash) return { isOpaque: false, width: 0, height: 0 };
  if (alphaCache[imageHash]) return alphaCache[imageHash];

  try {
    var img = figma.getImageByHash(imageHash);
    if (!img) return { isOpaque: false, width: 0, height: 0 };
    var bytes = await img.getBytesAsync();
    if (isJpeg(bytes)) {
      var jpegRes = { isOpaque: true, width: 0, height: 0 };
      alphaCache[imageHash] = jpegRes;
      return jpegRes;
    }
    var uiRes = await checkImageAlphaViaUI(imageHash, bytes);
    alphaCache[imageHash] = uiRes;
    return uiRes;
  } catch (e) {
    return { isOpaque: false, width: 0, height: 0 };
  }
}

function fitCoversBox(rectBox, imgW, imgH) {
  if (!imgW || !imgH || !rectBox.width || !rectBox.height) return true;
  var boxRatio = rectBox.width / rectBox.height;
  var imgRatio = imgW / imgH;
  return Math.abs(boxRatio - imgRatio) / boxRatio < 0.02;
}

async function exportNodePng(node) {
  var maxDim = Math.max(node.width || 1, node.height || 1);
  var scale = maxDim > 1000 ? 1000 / maxDim : 1;
  return await node.exportAsync({
    format: 'PNG',
    constraint: { type: 'SCALE', value: scale }
  });
}

function comparePngViaUI(beforeBytes, afterBytes) {
  return new Promise(function (resolve) {
    var id = ++compareSeq;
    var timer = setTimeout(function () {
      if (pendingCompare[id]) {
        delete pendingCompare[id];
        resolve({ sameSize: false, maxDiff: 255, meanDiff: 255, changedPx: -1 });
      }
    }, 15000);
    pendingCompare[id] = function (res) {
      clearTimeout(timer);
      resolve(res);
    };
    figma.ui.postMessage({
      type: 'compare-png',
      id: id,
      beforeBytes: beforeBytes,
      afterBytes: afterBytes
    });
  });
}

function isPixelMatch(cmp) {
  return Boolean(cmp && cmp.sameSize && cmp.maxDiff <= 4 && cmp.meanDiff <= 0.3);
}

// --- Occluded Bottom Image Detection ---

function getClipRect(cover) {
  if (cover.type === 'FRAME' && cover.clipsContent) {
    return getBox(cover);
  }
  if (cover.type === 'GROUP' && Array.isArray(cover.children)) {
    for (var i = 0; i < cover.children.length; i++) {
      if (cover.children[i].isMask) {
        return getBox(cover.children[i]);
      }
    }
  }
  return getBox(cover);
}

function collectVisibleRectsInOrder(node, effOpacity, inheritedBlend, out) {
  if (!node.visible) return;
  var op = effOpacity * (typeof node.opacity === 'number' ? node.opacity : 1);
  var bm = node.blendMode && node.blendMode !== 'PASS_THROUGH' ? node.blendMode : inheritedBlend;

  if (node.type === 'RECTANGLE') {
    if (!node.isMask) {
      out.push({ node: node, effOpacity: op, blendMode: bm });
    }
    return;
  }

  if (Array.isArray(node.children)) {
    for (var i = 0; i < node.children.length; i++) {
      collectVisibleRectsInOrder(node.children[i], op, bm, out);
    }
  }
}

function hasImageOrSolidFill(node) {
  if (node.fills === figma.mixed || !Array.isArray(node.fills)) return false;
  for (var i = 0; i < node.fills.length; i++) {
    var f = node.fills[i];
    if (f.visible !== false && (f.type === 'IMAGE' || f.type === 'SOLID')) return true;
  }
  return false;
}

async function isOpaqueFullCoverOccluder(entry, clipRect, opts) {
  var node = entry.node;
  if (entry.effOpacity < 0.999) return false;
  if (entry.blendMode && entry.blendMode !== 'NORMAL' && entry.blendMode !== 'PASS_THROUGH') return false;
  if (hasCornerRadius(node)) return false;
  if (node.fills === figma.mixed || !Array.isArray(node.fills)) return false;
  if (Array.isArray(node.effects)) {
    for (var ei = 0; ei < node.effects.length; ei++) {
      var eff = node.effects[ei];
      if (eff && eff.visible !== false && eff.type === 'LAYER_BLUR') return false;
    }
  }

  var box = getBox(node);
  var testBox = box;
  var rotDeg = Math.abs(node.rotation || 0);
  if (rotDeg > 1e-4) {
    var rad = (rotDeg * Math.PI) / 180;
    var sinR = Math.abs(Math.sin(rad));
    var shrinkX = (typeof node.width === 'number' ? node.width : box.width) * sinR;
    var shrinkY = (typeof node.height === 'number' ? node.height : box.height) * sinR;
    testBox = {
      x: box.x + shrinkX,
      y: box.y + shrinkY,
      width: Math.max(0, box.width - 2 * shrinkX),
      height: Math.max(0, box.height - 2 * shrinkY)
    };
  }
  if (!boxCovers(testBox, clipRect, opts.edgeTolerance)) return false;

  for (var i = 0; i < node.fills.length; i++) {
    var f = node.fills[i];
    if (f.visible === false) continue;
    if (f.blendMode && f.blendMode !== 'NORMAL') continue;
    var fOp = typeof f.opacity === 'number' ? f.opacity : 1;
    if (fOp < 0.999) continue;

    if (f.type === 'SOLID') {
      return true;
    }
    if (f.type === 'IMAGE') {
      if (!opts.checkAlpha) return true;
      var info = await getImageAlphaInfo(f.imageHash);
      if (!info.isOpaque) continue;
      if (f.scaleMode === 'FIT' && !fitCoversBox(box, info.width, info.height)) continue;
      return true;
    }
  }
  return false;
}

async function analyzeCoverOcclusion(cover, opts) {
  if (!cover || !Array.isArray(cover.children) || cover.children.length === 0) {
    return null;
  }
  var clipRect = getClipRect(cover);
  var entries = [];
  for (var i = 0; i < cover.children.length; i++) {
    collectVisibleRectsInOrder(cover.children[i], 1, 'NORMAL', entries);
  }

  var occluderIdx = -1;
  for (var j = entries.length - 1; j >= 0; j--) {
    if (await isOpaqueFullCoverOccluder(entries[j], clipRect, opts)) {
      occluderIdx = j;
      break;
    }
  }
  if (occluderIdx <= 0) return null;

  var occluder = entries[occluderIdx].node;
  var occBox = getBox(occluder);
  var toDelete = [];
  for (var k = 0; k < occluderIdx; k++) {
    var candidate = entries[k].node;
    if (hasImageOrSolidFill(candidate)) {
      toDelete.push(candidate);
    }
  }
  if (toDelete.length === 0) return null;

  // Check if occluder (or same-box tint overlay right above it) has a subpixel gap inside clipRect
  var gapFix = null;
  if (opts.fixSubpixelGap && Math.abs(occluder.rotation || 0) < 1e-4) {
    var dL = occBox.x - clipRect.x;
    var dT = occBox.y - clipRect.y;
    var dR = (clipRect.x + clipRect.width) - (occBox.x + occBox.width);
    var dB = (clipRect.y + clipRect.height) - (occBox.y + occBox.height);
    if ((dL > 0 && dL <= opts.edgeTolerance) ||
        (dT > 0 && dT <= opts.edgeTolerance) ||
        (dR > 0 && dR <= opts.edgeTolerance) ||
        (dB > 0 && dB <= opts.edgeTolerance)) {
      var expandTargets = [occluder];
      for (var m = occluderIdx + 1; m < entries.length; m++) {
        var sib = entries[m].node;
        var sb = getBox(sib);
        if (Math.abs(sb.x - occBox.x) < 0.05 &&
            Math.abs(sb.y - occBox.y) < 0.05 &&
            Math.abs(sb.width - occBox.width) < 0.05 &&
            Math.abs(sb.height - occBox.height) < 0.05 &&
            Math.abs(sib.rotation || 0) < 1e-4) {
          expandTargets.push(sib);
        }
      }
      gapFix = {
        targets: expandTargets,
        dx: dL > 0 ? -dL : 0,
        dy: dT > 0 ? -dT : 0,
        dw: (dL > 0 ? dL : 0) + (dR > 0 ? dR : 0),
        dh: (dT > 0 ? dT : 0) + (dB > 0 ? dB : 0)
      };
    }
  }

  return {
    toDelete: toDelete,
    gapFix: gapFix
  };
}

// --- Frame Conversion ---

function collectFramesPostOrder(nodes, out) {
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i];
    if (Array.isArray(n.children)) {
      collectFramesPostOrder(n.children, out);
    }
    if (n.type === 'FRAME') {
      out.push(n);
    }
  }
}

function childrenOverflowFrame(frame) {
  var fb = getBox(frame);
  for (var i = 0; i < frame.children.length; i++) {
    var ch = frame.children[i];
    if (!ch.visible) continue;
    var cb = getBox(ch);
    if (cb.x < fb.x - 0.1 || cb.y < fb.y - 0.1 ||
        cb.x + cb.width > fb.x + fb.width + 0.1 ||
        cb.y + cb.height > fb.y + fb.height + 0.1) {
      return true;
    }
  }
  return false;
}

function hasVisibleFills(fills) {
  if (fills === figma.mixed || !Array.isArray(fills)) return false;
  for (var i = 0; i < fills.length; i++) {
    if (fills[i].visible !== false) return true;
  }
  return false;
}

async function frameNeedsBgLayer(frame) {
  if (!hasVisibleFills(frame.fills)) return false;
  var fb = getBox(frame);
  for (var i = 0; i < frame.children.length; i++) {
    var ch = frame.children[i];
    if (!ch.visible || ch.type !== 'RECTANGLE' || ch.isMask) continue;
    var ok = await isOpaqueFullCoverOccluder(
      { node: ch, effOpacity: typeof ch.opacity === 'number' ? ch.opacity : 1, blendMode: ch.blendMode || 'NORMAL' },
      fb,
      { checkAlpha: false, edgeTolerance: 0.05 }
    );
    if (ok) return false;
  }
  return true;
}

function hasVisibleStrokes(node) {
  if (!node || !Array.isArray(node.strokes) || node.strokes.length === 0) return false;
  var hasVis = false;
  for (var i = 0; i < node.strokes.length; i++) {
    if (node.strokes[i] && node.strokes[i].visible !== false) {
      hasVis = true;
      break;
    }
  }
  if (!hasVis) return false;
  if (node.strokeWeight === figma.mixed) {
    return (
      (node.strokeTopWeight || 0) > 0 ||
      (node.strokeRightWeight || 0) > 0 ||
      (node.strokeBottomWeight || 0) > 0 ||
      (node.strokeLeftWeight || 0) > 0
    );
  }
  return typeof node.strokeWeight === 'number' && node.strokeWeight > 0;
}

async function convertEmptyFrameToRect(frame) {
  var parent = frame.parent;
  if (!parent) return null;
  var idx = parent.children.indexOf(frame);
  var rect = figma.createRectangle();
  parent.insertChild(idx, rect);
  rect.resize(Math.max(0.01, frame.width), Math.max(0.01, frame.height));
  await copyVisualProps(frame, rect);
  rect.relativeTransform = cloneData(frame.relativeTransform);
  rect.locked = frame.locked;
  frame.remove();
  return rect;
}

async function convertContainerFrameToGroup(frame) {
  var parent = frame.parent;
  if (!parent) return null;
  var idx = parent.children.indexOf(frame);
  var fT = cloneData(frame.relativeTransform);

  var needsMask = frame.clipsContent && (
    parent.type === 'PAGE' ||
    hasCornerRadius(frame) ||
    childrenOverflowFrame(frame)
  );
  var needsBg = await frameNeedsBgLayer(frame);
  var needsStroke = hasVisibleStrokes(frame);

  if (needsBg) {
    var bg = figma.createRectangle();
    bg.name = 'BG';
    bg.resize(Math.max(0.01, frame.width), Math.max(0.01, frame.height));
    bg.x = 0;
    bg.y = 0;
    await copyFillProps(frame, bg);
    copyCornerRadius(frame, bg);
    frame.insertChild(0, bg);
  }

  if (needsMask) {
    var mask = figma.createRectangle();
    mask.name = 'Mask';
    mask.resize(Math.max(0.01, frame.width), Math.max(0.01, frame.height));
    mask.x = 0;
    mask.y = 0;
    mask.fills = [{ type: 'SOLID', visible: true, opacity: 1, color: { r: 0.8509804, g: 0.8509804, b: 0.8509804 } }];
    copyCornerRadius(frame, mask);
    mask.isMask = true;
    mask.maskType = 'ALPHA';
    frame.insertChild(0, mask);
  }

  var group;
  if (needsStroke) {
    var border = figma.createRectangle();
    border.name = 'Border';
    border.resize(Math.max(0.01, frame.width), Math.max(0.01, frame.height));
    border.x = 0;
    border.y = 0;
    border.fills = [];
    copyCornerRadius(frame, border);
    await copyStrokeProps(frame, border);

    if (needsMask && (frame.strokeAlign === 'OUTSIDE' || frame.strokeAlign === 'CENTER')) {
      var clipKids = frame.children.slice();
      var clipGroup = figma.group(clipKids, frame);
      clipGroup.name = 'Content';
      frame.insertChild(frame.children.length, border);
      group = figma.group([clipGroup, border], frame);
    } else {
      frame.insertChild(frame.children.length, border);
      group = figma.group(frame.children.slice(), frame);
    }
  } else {
    var kids = frame.children.slice();
    group = figma.group(kids, frame);
  }

  group.name = frame.name;
  group.visible = frame.visible;
  if (typeof frame.opacity === 'number') group.opacity = frame.opacity;
  if (frame.blendMode) group.blendMode = frame.blendMode;
  await copyEffectProps(frame, group);
  await copyNodeBoundVariables(frame, group, ['opacity']);

  var gX = group.x;
  var gY = group.y;
  var gT = cloneData(group.relativeTransform);

  parent.insertChild(idx, group);

  if (isUnrotatedIdentityScale(fT)) {
    group.x = gX + fT[0][2];
    group.y = gY + fT[1][2];
  } else {
    group.relativeTransform = multiplyTransform(fT, gT);
  }

  group.locked = frame.locked;
  frame.remove();
  return group;
}

// --- Grid Alignment ---

function extractPrefixNumber(name) {
  var m = /^\s*(\d+)\s*[-_.、\s]/.exec(name || '');
  return m ? parseInt(m[1], 10) : null;
}

function getAlignCandidates(targets, scope, skipText) {
  var list = [];
  for (var i = 0; i < targets.length; i++) {
    var n = targets[i];
    if (!n || n.removed) continue;
    if (scope === 'page' && skipText && n.type === 'TEXT') continue;
    list.push(n);
  }
  return list;
}

function sortAlignTargets(list, sortMode) {
  var arr = list.slice();
  arr.sort(function (a, b) {
    if (sortMode === 'namePrefix') {
      var na = extractPrefixNumber(a.name);
      var nb = extractPrefixNumber(b.name);
      if (na !== null && nb !== null && na !== nb) return na - nb;
      if (na !== null && nb === null) return -1;
      if (na === null && nb !== null) return 1;
    }
    var rowDiff = Math.round(a.y / 40) - Math.round(b.y / 40);
    if (rowDiff !== 0) return rowDiff;
    if (Math.abs(a.y - b.y) > 40) return a.y - b.y;
    return a.x - b.x;
  });
  return arr;
}

function alignToGrid(targets, opts) {
  var list = getAlignCandidates(targets, opts.scope, opts.skipText);
  if (list.length === 0) return 0;

  var sorted = sortAlignTargets(list, opts.sortMode);
  var cols = Math.max(1, parseInt(opts.columns, 10) || 3);
  var gapX = typeof opts.gapX === 'number' ? opts.gapX : 31;
  var gapY = typeof opts.gapY === 'number' ? opts.gapY : 66;

  // Anchor origin at first sorted item rounded to px
  var x0 = Math.round(sorted[0].x);
  var y0 = Math.round(sorted[0].y);

  var colWidths = [];
  var rowHeights = [];
  for (var c = 0; c < cols; c++) colWidths.push(0);
  var numRows = Math.ceil(sorted.length / cols);
  for (var r = 0; r < numRows; r++) rowHeights.push(0);

  for (var idx = 0; idx < sorted.length; idx++) {
    var row = Math.floor(idx / cols);
    var col = idx % cols;
    var w = Math.round(sorted[idx].width * 100) / 100;
    var h = Math.round(sorted[idx].height * 100) / 100;
    if (w > colWidths[col]) colWidths[col] = w;
    if (h > rowHeights[row]) rowHeights[row] = h;
  }

  var colX = [x0];
  for (var c2 = 1; c2 < cols; c2++) {
    colX.push(colX[c2 - 1] + colWidths[c2 - 1] + gapX);
  }
  var rowY = [y0];
  for (var r2 = 1; r2 < numRows; r2++) {
    rowY.push(rowY[r2 - 1] + rowHeights[r2 - 1] + gapY);
  }

  var movedCount = 0;
  for (var k = 0; k < sorted.length; k++) {
    var node = sorted[k];
    var rIdx = Math.floor(k / cols);
    var cIdx = k % cols;
    var tx = colX[cIdx];
    var ty = rowY[rIdx];
    if (Math.abs(node.x - tx) > 0.001 || Math.abs(node.y - ty) > 0.001) {
      node.x = tx;
      node.y = ty;
      movedCount++;
    }
  }
  return movedCount;
}

// --- Preview & Run Pipelines ---

async function runPreview(opts) {
  var targets = resolveTargets(opts.scope);
  if (opts.scope === 'selection' && targets.length === 0) {
    return { error: '请先在画布中选中至少一个图层或组，或切换为「当前页面」。' };
  }

  var hiddenList = [];
  if (opts.deleteHidden) {
    collectHiddenNodes(targets, hiddenList);
  }

  var hiddenSet = {};
  for (var h = 0; h < hiddenList.length; h++) hiddenSet[hiddenList[h].id] = true;

  var redundantImageCount = 0;
  var gapFixCount = 0;
  if (opts.deleteRedundantImages) {
    for (var i = 0; i < targets.length; i++) {
      var t = targets[i];
      if (hiddenSet[t.id]) continue;
      if (t.type === 'GROUP' || t.type === 'FRAME') {
        var res = await analyzeCoverOcclusion(t, {
          checkAlpha: opts.checkAlpha,
          fixSubpixelGap: opts.fixSubpixelGap,
          edgeTolerance: 1.5
        });
        if (res) {
          redundantImageCount += res.toDelete.length;
          if (res.gapFix) gapFixCount++;
        }
      }
    }
  }

  var emptyFrameCount = 0;
  var containerFrameCount = 0;
  if (opts.convertFrames) {
    var frames = [];
    collectFramesPostOrder(targets, frames);
    for (var f = 0; f < frames.length; f++) {
      if (hiddenSet[frames[f].id]) continue;
      if (frames[f].children.length === 0) emptyFrameCount++;
      else containerFrameCount++;
    }
  }

  var alignCount = 0;
  if (opts.alignGrid) {
    var visibleTargets = [];
    for (var vt = 0; vt < targets.length; vt++) {
      if (!hiddenSet[targets[vt].id]) visibleTargets.push(targets[vt]);
    }
    alignCount = getAlignCandidates(visibleTargets, opts.scope, opts.skipText).length;
  }

  return {
    preview: true,
    pageName: figma.currentPage.name,
    targetCount: targets.length,
    hiddenCount: hiddenList.length,
    redundantImageCount: redundantImageCount,
    gapFixCount: gapFixCount,
    verifyPixels: Boolean(opts.verifyPixels),
    emptyFrameCount: emptyFrameCount,
    containerFrameCount: containerFrameCount,
    alignCount: alignCount
  };
}

function saveAndApplyGapFix(gapFix) {
  if (!gapFix) return null;
  var saved = [];
  for (var g = 0; g < gapFix.targets.length; g++) {
    var node = gapFix.targets[g];
    if (node.removed) continue;
    saved.push({ node: node, x: node.x, y: node.y, width: node.width, height: node.height });
    node.x = node.x + gapFix.dx;
    node.y = node.y + gapFix.dy;
    node.resize(node.width + gapFix.dw, node.height + gapFix.dh);
  }
  return saved;
}

function restoreGapFix(saved) {
  if (!saved) return;
  for (var i = 0; i < saved.length; i++) {
    var s = saved[i];
    if (s.node.removed) continue;
    s.node.x = s.x;
    s.node.y = s.y;
    s.node.resize(s.width, s.height);
  }
}

function recordPreserved(stats, coverName, layerName) {
  stats.imagesPreservedByVerify++;
  if (stats.preservedDetails.length < 10) {
    stats.preservedDetails.push(coverName + ' / ' + layerName);
  }
}

async function runExecute(opts) {
  var targets = resolveTargets(opts.scope);
  if (opts.scope === 'selection' && targets.length === 0) {
    return { error: '请先在画布中选中至少一个图层或组，或切换为「当前页面」。' };
  }

  var stats = {
    preview: false,
    pageName: figma.currentPage.name,
    hiddenDeleted: 0,
    imagesDeleted: 0,
    imagesPreservedByVerify: 0,
    pixelVerifiedCovers: 0,
    preservedDetails: [],
    gapFixed: 0,
    emptyFramesConverted: 0,
    containerFramesConverted: 0,
    alignedCount: 0
  };

  // 1. Delete hidden layers
  if (opts.deleteHidden) {
    var hiddenList = [];
    collectHiddenNodes(targets, hiddenList);
    for (var h = 0; h < hiddenList.length; h++) {
      if (!hiddenList[h].removed) {
        hiddenList[h].remove();
        stats.hiddenDeleted++;
      }
    }
    targets = targets.filter(function (n) { return !n.removed; });
  }

  // 2. Delete occluded bottom images (+ optional pixel-diff verification & subpixel seam repair)
  if (opts.deleteRedundantImages) {
    var occlusionTasks = [];
    for (var i = 0; i < targets.length; i++) {
      var cover = targets[i];
      if (cover.removed || (cover.type !== 'GROUP' && cover.type !== 'FRAME')) continue;
      var res = await analyzeCoverOcclusion(cover, {
        checkAlpha: opts.checkAlpha,
        fixSubpixelGap: opts.fixSubpixelGap,
        edgeTolerance: 1.5
      });
      if (res) {
        occlusionTasks.push({ cover: cover, res: res });
      }
    }

    for (var ti = 0; ti < occlusionTasks.length; ti++) {
      var task = occlusionTasks[ti];
      var cv = task.cover;
      var oc = task.res;

      if (!opts.verifyPixels) {
        for (var d = 0; d < oc.toDelete.length; d++) {
          if (!oc.toDelete[d].removed) {
            oc.toDelete[d].remove();
            stats.imagesDeleted++;
          }
        }
        if (oc.gapFix) {
          saveAndApplyGapFix(oc.gapFix);
          stats.gapFixed++;
        }
        continue;
      }

      figma.ui.postMessage({
        type: 'progress',
        text: '正在像素验真 (' + (ti + 1) + '/' + occlusionTasks.length + ')：' + cv.name
      });

      var beforeBytes = null;
      try {
        beforeBytes = await exportNodePng(cv);
      } catch (expErr) {
        beforeBytes = null;
      }

      if (!beforeBytes) {
        for (var p0 = 0; p0 < oc.toDelete.length; p0++) {
          recordPreserved(stats, cv.name, oc.toDelete[p0].name);
        }
        continue;
      }

      // Fast-path: hide all candidates (+ temporary gapFix) and compare once
      for (var d1 = 0; d1 < oc.toDelete.length; d1++) {
        if (!oc.toDelete[d1].removed) oc.toDelete[d1].visible = false;
      }
      var savedGap = oc.gapFix ? saveAndApplyGapFix(oc.gapFix) : null;

      var batchMatch = false;
      try {
        var afterBytes = await exportNodePng(cv);
        var cmp = await comparePngViaUI(beforeBytes, afterBytes);
        batchMatch = isPixelMatch(cmp);
      } catch (cmpErr) {
        batchMatch = false;
      }

      if (batchMatch) {
        for (var d2 = 0; d2 < oc.toDelete.length; d2++) {
          if (!oc.toDelete[d2].removed) {
            oc.toDelete[d2].remove();
            stats.imagesDeleted++;
          }
        }
        if (oc.gapFix) stats.gapFixed++;
        stats.pixelVerifiedCovers++;
        continue;
      }

      // Batch check had a pixel diff: roll back gapFix and visibility, then test one by one
      restoreGapFix(savedGap);
      for (var r1 = 0; r1 < oc.toDelete.length; r1++) {
        if (!oc.toDelete[r1].removed) oc.toDelete[r1].visible = true;
      }

      if (oc.toDelete.length === 1 && !savedGap) {
        recordPreserved(stats, cv.name, oc.toDelete[0].name);
        continue;
      }

      var deletedAnyInFallback = false;
      for (var k = 0; k < oc.toDelete.length; k++) {
        var cand = oc.toDelete[k];
        if (cand.removed) continue;
        cand.visible = false;
        var singleMatch = false;
        try {
          var afterSingle = await exportNodePng(cv);
          var cmpSingle = await comparePngViaUI(beforeBytes, afterSingle);
          singleMatch = isPixelMatch(cmpSingle);
        } catch (singleErr) {
          singleMatch = false;
        }
        if (singleMatch) {
          cand.remove();
          stats.imagesDeleted++;
          deletedAnyInFallback = true;
        } else {
          cand.visible = true;
          recordPreserved(stats, cv.name, cand.name);
        }
      }
      if (deletedAnyInFallback) stats.pixelVerifiedCovers++;
    }
  }

  // 3. Convert frames (post-order: empty -> rectangle, container -> group)
  if (opts.convertFrames) {
    var replacedTop = {};
    var frames = [];
    collectFramesPostOrder(targets, frames);
    for (var f = 0; f < frames.length; f++) {
      var fr = frames[f];
      if (fr.removed) continue;
      if (fr.children.length === 0) {
        var rect = await convertEmptyFrameToRect(fr);
        if (rect) {
          replacedTop[fr.id] = rect;
          stats.emptyFramesConverted++;
        }
      } else {
        var grp = await convertContainerFrameToGroup(fr);
        if (grp) {
          replacedTop[fr.id] = grp;
          stats.containerFramesConverted++;
        }
      }
    }
    targets = targets.map(function (t) {
      return replacedTop[t.id] ? replacedTop[t.id] : t;
    }).filter(function (n) { return n && !n.removed; });

    if (opts.scope === 'selection' && targets.length > 0) {
      figma.currentPage.selection = targets;
    }
  }

  // 4. Grid alignment
  if (opts.alignGrid) {
    stats.alignedCount = alignToGrid(targets, opts);
  }

  figma.notify(
    '完成：删隐藏 ' + stats.hiddenDeleted +
    '，删底图 ' + stats.imagesDeleted +
    (stats.imagesPreservedByVerify ? '（验真保留 ' + stats.imagesPreservedByVerify + '）' : '') +
    '，转矩形 ' + stats.emptyFramesConverted +
    '，转组 ' + stats.containerFramesConverted +
    '，对齐 ' + stats.alignedCount
  );

  return stats;
}

figma.ui.onmessage = async function (msg) {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'ui-ready') {
    postSelectionInfo();
    return;
  }

  if (msg.type === 'alpha-result') {
    var cb = pendingAlpha[msg.id];
    if (cb) {
      delete pendingAlpha[msg.id];
      cb({
        isOpaque: Boolean(msg.isOpaque),
        width: msg.width || 0,
        height: msg.height || 0
      });
    }
    return;
  }

  if (msg.type === 'compare-result') {
    var cmpCb = pendingCompare[msg.id];
    if (cmpCb) {
      delete pendingCompare[msg.id];
      cmpCb({
        sameSize: Boolean(msg.sameSize),
        maxDiff: typeof msg.maxDiff === 'number' ? msg.maxDiff : 255,
        meanDiff: typeof msg.meanDiff === 'number' ? msg.meanDiff : 255,
        changedPx: typeof msg.changedPx === 'number' ? msg.changedPx : -1
      });
    }
    return;
  }

  if (msg.type === 'preview') {
    var pRes = await runPreview(msg.options || {});
    figma.ui.postMessage({ type: 'result', data: pRes });
    return;
  }

  if (msg.type === 'run') {
    try {
      var rRes = await runExecute(msg.options || {});
      figma.ui.postMessage({ type: 'result', data: rRes });
      postSelectionInfo();
    } catch (err) {
      var errMsg = err && err.message ? err.message : String(err);
      figma.notify('执行失败：' + errMsg, { error: true });
      figma.ui.postMessage({ type: 'result', data: { error: errMsg } });
    }
  }
};
