// 图层清理 - Figma Plugin (ES2019 compatible, no bundler needed)
figma.showUI(__html__, { width: 340, height: 630, themeColors: true });

var alphaCache = {};
var alphaSeq = 0;
var pendingAlpha = {};
var compareSeq = 0;
var pendingCompare = {};
var isRunning = false;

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

async function bindNodeVariableAlias(dst, field, alias) {
  if (!dst || dst.removed || !alias || Array.isArray(alias) || !alias.id || typeof dst.setBoundVariable !== 'function') {
    return;
  }
  var hasVarsApi =
    typeof figma !== 'undefined' &&
    figma.variables &&
    typeof figma.variables.getVariableByIdAsync === 'function';
  if (!hasVarsApi) return;
  try {
    var variable = await figma.variables.getVariableByIdAsync(alias.id);
    if (variable && !dst.removed) {
      dst.setBoundVariable(field, variable);
    }
  } catch (e) {}
}

async function copyNodeBoundVariables(src, dst, fields) {
  if (!src || !dst || !src.boundVariables || typeof dst.setBoundVariable !== 'function') return;
  for (var i = 0; i < fields.length; i++) {
    var field = fields[i];
    await bindNodeVariableAlias(dst, field, src.boundVariables[field]);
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

function getRenderBox(node) {
  if (node && node.absoluteRenderBounds) {
    return node.absoluteRenderBounds;
  }
  return getBox(node);
}

function boxesClose(a, b, tol) {
  if (!a || !b) return false;
  return (
    Math.abs(a.x - b.x) <= tol &&
    Math.abs(a.y - b.y) <= tol &&
    Math.abs(a.width - b.width) <= tol &&
    Math.abs(a.height - b.height) <= tol
  );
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

function splitFrameEffects(effects) {
  var boxEffects = [];
  var groupEffects = [];
  if (!Array.isArray(effects)) {
    return { boxEffects: boxEffects, groupEffects: groupEffects };
  }
  for (var i = 0; i < effects.length; i++) {
    var eff = effects[i];
    if (!eff) continue;
    if (eff.type === 'LAYER_BLUR') {
      groupEffects.push(eff);
    } else {
      boxEffects.push(eff);
    }
  }
  return { boxEffects: boxEffects, groupEffects: groupEffects };
}

function hasVisibleBoxEffects(effects) {
  if (!Array.isArray(effects)) return false;
  for (var i = 0; i < effects.length; i++) {
    var eff = effects[i];
    if (eff && eff.visible !== false && eff.type !== 'LAYER_BLUR') return true;
  }
  return false;
}

async function copyEffectListAndStyle(srcEffects, srcEffectStyleId, dst) {
  if (Array.isArray(srcEffects)) {
    var preparedEffects = await prepareEffects(srcEffects);
    try {
      dst.effects = preparedEffects;
    } catch (e1) {
      var cleanEffects = sanitizeEffects(srcEffects);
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
  if (srcEffectStyleId && srcEffectStyleId !== figma.mixed && typeof srcEffectStyleId === 'string') {
    try {
      if (typeof dst.setEffectStyleIdAsync === 'function') {
        await dst.setEffectStyleIdAsync(srcEffectStyleId);
      } else {
        dst.effectStyleId = srcEffectStyleId;
      }
    } catch (e5) {}
  }
}

async function copyEffectProps(src, dst) {
  await copyEffectListAndStyle(src.effects, src.effectStyleId, dst);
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
  if (scope !== 'selection') {
    return figma.currentPage.children.slice();
  }
  var sel = figma.currentPage.selection.slice();
  if (sel.length <= 1) return sel;
  var selMap = {};
  for (var i = 0; i < sel.length; i++) {
    if (sel[i]) selMap[sel[i].id] = true;
  }
  var out = [];
  for (var j = 0; j < sel.length; j++) {
    var node = sel[j];
    if (!node) continue;
    var p = node.parent;
    var hasSelectedAncestor = false;
    while (p && p.type !== 'PAGE' && p.type !== 'DOCUMENT') {
      if (selMap[p.id]) {
        hasSelectedAncestor = true;
        break;
      }
      p = p.parent;
    }
    if (!hasSelectedAncestor) out.push(node);
  }
  return out;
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

async function exportRegionPng(box, fallbackNode) {
  if (box && box.width > 0 && box.height > 0 && typeof figma.createSlice === 'function') {
    var slice = figma.createSlice();
    try {
      if (slice.parent !== figma.currentPage && typeof figma.currentPage.appendChild === 'function') {
        figma.currentPage.appendChild(slice);
      }
      slice.x = box.x;
      slice.y = box.y;
      slice.resize(Math.max(1, box.width), Math.max(1, box.height));
      var maxDim = Math.max(slice.width || 1, slice.height || 1);
      var scale = maxDim > 1600 ? 1600 / maxDim : 1;
      return await slice.exportAsync({
        format: 'PNG',
        constraint: { type: 'SCALE', value: scale }
      });
    } finally {
      try {
        if (!slice.removed) slice.remove();
      } catch (eRm) {}
    }
  }
  if (fallbackNode) {
    return await exportNodePng(fallbackNode);
  }
  return null;
}

function comparePngViaUI(beforeBytes, afterBytes) {
  return new Promise(function (resolve) {
    var id = ++compareSeq;
    var timer = setTimeout(function () {
      if (pendingCompare[id]) {
        delete pendingCompare[id];
        resolve({ sameSize: false, maxDiff: 255, meanDiff: 255, changedPx: -1, majorDiffPx: -1, totalPx: 0 });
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

function isWholePixelMatch(cmp) {
  if (!cmp || !cmp.sameSize) return false;
  if (cmp.maxDiff <= 8 && cmp.meanDiff <= 0.35) return true;
  if (cmp.majorDiffPx === 0 && cmp.maxDiff <= 24 && cmp.meanDiff <= 0.5) return true;
  if (cmp.totalPx > 0 && cmp.majorDiffPx >= 0) {
    var allowedMajor = Math.max(8, Math.round(cmp.totalPx * 0.00015));
    if (cmp.majorDiffPx <= allowedMajor && cmp.maxDiff <= 36 && cmp.meanDiff <= 0.25) {
      return true;
    }
  }
  return false;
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

// --- Auto Layout Removal ---

function hasAutoLayout(node) {
  if (!node || node.removed) return false;
  if (node.type !== 'FRAME' && node.type !== 'COMPONENT') return false;
  return Boolean(node.layoutMode && node.layoutMode !== 'NONE');
}

function collectAutoLayoutNodesPreOrder(nodes, out) {
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i];
    if (!n || n.removed) continue;
    if (hasAutoLayout(n)) {
      out.push(n);
    }
    if (n.type !== 'INSTANCE' && Array.isArray(n.children)) {
      collectAutoLayoutNodesPreOrder(n.children, out);
    }
  }
}

function removeAutoLayoutFromNode(node) {
  if (!hasAutoLayout(node)) return false;
  var origW = node.width;
  var origH = node.height;
  var reverseZ = Boolean(node.itemReverseZIndex);
  var childSnaps = [];

  if (Array.isArray(node.children)) {
    for (var i = 0; i < node.children.length; i++) {
      var ch = node.children[i];
      childSnaps.push({
        node: ch,
        x: ch.x,
        y: ch.y,
        width: ch.width,
        height: ch.height,
        transform: cloneData(ch.relativeTransform)
      });
    }
  }

  try {
    node.layoutMode = 'NONE';
  } catch (eLayout) {
    return false;
  }

  if (reverseZ && childSnaps.length > 1 && typeof node.insertChild === 'function') {
    try {
      for (var z = 0; z < childSnaps.length; z++) {
        node.insertChild(0, childSnaps[z].node);
      }
    } catch (eZ) {}
  }

  try {
    if (Math.abs(node.width - origW) > 0.01 || Math.abs(node.height - origH) > 0.01) {
      if (typeof node.resizeWithoutConstraints === 'function') {
        node.resizeWithoutConstraints(Math.max(0.01, origW), Math.max(0.01, origH));
      } else if (typeof node.resize === 'function') {
        node.resize(Math.max(0.01, origW), Math.max(0.01, origH));
      }
    }
  } catch (eSize) {}

  for (var j = 0; j < childSnaps.length; j++) {
    var s = childSnaps[j];
    var c = s.node;
    if (!c || c.removed) continue;
    try {
      if (c.type !== 'GROUP' && (Math.abs(c.width - s.width) > 0.01 || Math.abs(c.height - s.height) > 0.01)) {
        if (typeof c.resizeWithoutConstraints === 'function') {
          c.resizeWithoutConstraints(Math.max(0.01, s.width), Math.max(0.01, s.height));
        } else if (typeof c.resize === 'function') {
          c.resize(Math.max(0.01, s.width), Math.max(0.01, s.height));
        }
      }
      if (Math.abs(c.x - s.x) > 0.01 || Math.abs(c.y - s.y) > 0.01) {
        c.relativeTransform = cloneData(s.transform);
      }
    } catch (eCh) {}
  }

  return true;
}

function subtreeHasChanges(node, opts, isRoot) {
  if (!node || node.removed) return false;
  if (opts.deleteHidden && !node.visible) return true;
  if (node.type === 'INSTANCE') return false;
  if (opts.removeAutoLayout && hasAutoLayout(node)) return true;
  if (opts.convertFrames && node.type === 'FRAME') return true;
  if (isRoot && opts.deleteRedundantImages && (node.type === 'GROUP' || node.type === 'FRAME') &&
      Array.isArray(node.children) && node.children.length > 0) {
    return true;
  }
  if (Array.isArray(node.children)) {
    for (var i = 0; i < node.children.length; i++) {
      if (subtreeHasChanges(node.children[i], opts, false)) return true;
    }
  }
  return false;
}

function targetHasPotentialChanges(target, opts) {
  return subtreeHasChanges(target, opts, true);
}

// --- Frame Conversion ---

function collectFramesPostOrder(nodes, out) {
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i];
    if (!n || n.removed || n.type === 'INSTANCE') continue;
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

function childrenOverlapRoundedCorners(frame) {
  if (!hasCornerRadius(frame)) return false;
  var rTL = 0, rTR = 0, rBL = 0, rBR = 0;
  if (frame.cornerRadius === figma.mixed) {
    rTL = frame.topLeftRadius || 0;
    rTR = frame.topRightRadius || 0;
    rBL = frame.bottomLeftRadius || 0;
    rBR = frame.bottomRightRadius || 0;
  } else {
    var r = frame.cornerRadius || 0;
    rTL = r;
    rTR = r;
    rBL = r;
    rBR = r;
  }
  var fb = getBox(frame);
  for (var i = 0; i < frame.children.length; i++) {
    var ch = frame.children[i];
    if (!ch.visible) continue;
    var cb = getBox(ch);
    if (rTL > 0 && cb.x < fb.x + rTL - 0.1 && cb.y < fb.y + rTL - 0.1) return true;
    if (rTR > 0 && cb.x + cb.width > fb.x + fb.width - rTR + 0.1 && cb.y < fb.y + rTR - 0.1) return true;
    if (rBL > 0 && cb.x < fb.x + rBL - 0.1 && cb.y + cb.height > fb.y + fb.height - rBL + 0.1) return true;
    if (rBR > 0 && cb.x + cb.width > fb.x + fb.width - rBR + 0.1 && cb.y + cb.height > fb.y + fb.height - rBR + 0.1) return true;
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
  if (hasVisibleBoxEffects(frame.effects)) return true;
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

function removeTempNodes(list) {
  for (var i = 0; i < list.length; i++) {
    var n = list[i];
    if (n && !n.removed) {
      try { n.remove(); } catch (e) {}
    }
  }
}

async function convertEmptyFrameToRect(frame) {
  if (!frame || frame.removed) return null;
  var initParent = frame.parent;
  if (!initParent || initParent.removed) return null;

  var origLocked = Boolean(frame.locked);
  var origW = Math.max(0.01, frame.width);
  var origH = Math.max(0.01, frame.height);
  var origTransform = cloneData(frame.relativeTransform);

  var rect = figma.createRectangle();
  try {
    rect.resize(origW, origH);
    await copyVisualProps(frame, rect);
  } catch (ePrep) {
    removeTempNodes([rect]);
    throw ePrep;
  }

  if (!frame || frame.removed || !frame.parent || frame.parent.removed) {
    removeTempNodes([rect]);
    return null;
  }

  var liveParent = frame.parent;
  var liveIdx = liveParent.children.indexOf(frame);
  liveParent.insertChild(liveIdx, rect);
  rect.relativeTransform = origTransform;
  rect.locked = origLocked;
  if (!frame.removed) frame.remove();
  return rect;
}

async function convertContainerFrameToGroup(frame) {
  if (!frame || frame.removed) return null;
  var initParent = frame.parent;
  if (!initParent || initParent.removed || !Array.isArray(frame.children) || frame.children.length === 0) {
    return null;
  }

  // Snapshot all source metadata synchronously before any await or mutation
  var origName = frame.name;
  var origVisible = Boolean(frame.visible);
  var origLocked = Boolean(frame.locked);
  var origOpacity = typeof frame.opacity === 'number' ? frame.opacity : null;
  var origBlendMode = frame.blendMode || null;
  var origW = Math.max(0.01, frame.width);
  var origH = Math.max(0.01, frame.height);
  var fT = cloneData(frame.relativeTransform);
  var origClips = Boolean(frame.clipsContent);
  var origStrokeAlign = frame.strokeAlign;
  var origParentType = initParent.type;
  var effSplit = splitFrameEffects(frame.effects);
  var origEffects = Array.isArray(frame.effects) ? cloneData(frame.effects) : [];
  var origEffectStyleId = frame.effectStyleId && frame.effectStyleId !== figma.mixed && typeof frame.effectStyleId === 'string'
    ? frame.effectStyleId
    : '';
  var hasEffectStyle = Boolean(origEffectStyleId);
  var origOpacityVarAlias = frame.boundVariables && frame.boundVariables.opacity && !Array.isArray(frame.boundVariables.opacity)
    ? cloneData(frame.boundVariables.opacity)
    : null;

  var needsMask = origClips && (
    origParentType === 'PAGE' ||
    childrenOverflowFrame(frame) ||
    childrenOverlapRoundedCorners(frame)
  );
  var needsBg = await frameNeedsBgLayer(frame);
  if (!frame || frame.removed || !frame.parent || frame.parent.removed || !Array.isArray(frame.children) || frame.children.length === 0) {
    return null;
  }
  var needsStroke = hasVisibleStrokes(frame);

  var tempNodes = [];
  var bg = null;
  var mask = null;
  var border = null;
  try {
    if (needsBg) {
      bg = figma.createRectangle();
      tempNodes.push(bg);
      bg.name = 'BG';
      bg.resize(origW, origH);
      bg.x = 0;
      bg.y = 0;
      await copyFillProps(frame, bg);
      copyCornerRadius(frame, bg);
      if (effSplit.boxEffects.length > 0 || (hasEffectStyle && effSplit.groupEffects.length === 0)) {
        await copyEffectListAndStyle(
          effSplit.boxEffects,
          effSplit.groupEffects.length === 0 ? origEffectStyleId : '',
          bg
        );
      }
    }

    if (needsMask) {
      mask = figma.createRectangle();
      tempNodes.push(mask);
      mask.name = 'Mask';
      mask.resize(origW, origH);
      mask.x = 0;
      mask.y = 0;
      mask.fills = [{ type: 'SOLID', visible: true, opacity: 1, color: { r: 0.8509804, g: 0.8509804, b: 0.8509804 } }];
      copyCornerRadius(frame, mask);
      mask.isMask = true;
      mask.maskType = 'VECTOR';
    }

    if (needsStroke) {
      border = figma.createRectangle();
      tempNodes.push(border);
      border.name = 'Border';
      border.resize(origW, origH);
      border.x = 0;
      border.y = 0;
      border.fills = [];
      copyCornerRadius(frame, border);
      await copyStrokeProps(frame, border);
    }
  } catch (ePrep) {
    removeTempNodes(tempNodes);
    throw ePrep;
  }

  if (!frame || frame.removed || !frame.parent || frame.parent.removed || !Array.isArray(frame.children) || frame.children.length === 0) {
    removeTempNodes(tempNodes);
    return null;
  }

  // Synchronous tree assembly inside frame (zero awaits)
  var contentGroup = null;
  if (mask) {
    var hasExistingMaskChild = false;
    for (var mc = 0; mc < frame.children.length; mc++) {
      if (frame.children[mc] && frame.children[mc].isMask) {
        hasExistingMaskChild = true;
        break;
      }
    }
    if (hasExistingMaskChild && frame.children.length > 0) {
      var maskedContent = figma.group(frame.children.slice(), frame);
      maskedContent.name = 'MaskedContent';
    }

    frame.insertChild(0, mask);
    if (bg || (border && (origStrokeAlign === 'OUTSIDE' || origStrokeAlign === 'CENTER'))) {
      contentGroup = figma.group(frame.children.slice(), frame);
      contentGroup.name = 'Content';
    }
  }

  if (bg) {
    frame.insertChild(0, bg);
  }

  if (border) {
    if (mask && origStrokeAlign === 'INSIDE' && contentGroup) {
      contentGroup.insertChild(contentGroup.children.length, border);
    } else {
      frame.insertChild(frame.children.length, border);
    }
  }

  var kids = frame.children.slice();
  var group = figma.group(kids, frame);
  group.name = origName;
  group.visible = origVisible;
  if (origOpacity !== null) group.opacity = origOpacity;
  if (origBlendMode) group.blendMode = origBlendMode;

  var gX = group.x;
  var gY = group.y;
  var gT = cloneData(group.relativeTransform);

  // Insert group BEFORE removing frame so a GROUP parent never drops to 0 children
  var liveParent = frame.parent;
  var liveIdx = liveParent.children.indexOf(frame);
  liveParent.insertChild(liveIdx, group);

  if (isUnrotatedIdentityScale(fT)) {
    group.x = gX + fT[0][2];
    group.y = gY + fT[1][2];
  } else {
    group.relativeTransform = multiplyTransform(fT, gT);
  }

  if (!frame.removed) frame.remove();

  // Apply post-move group effects and boundVariables using pre-captured snapshots (never reads frame)
  if (bg) {
    if (effSplit.groupEffects.length > 0) {
      await copyEffectListAndStyle(effSplit.groupEffects, origEffectStyleId, group);
    }
  } else if (origEffects.length > 0 || hasEffectStyle) {
    await copyEffectListAndStyle(origEffects, origEffectStyleId, group);
  }
  if (origOpacityVarAlias) {
    await bindNodeVariableAlias(group, 'opacity', origOpacityVarAlias);
  }

  group.locked = origLocked;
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

  var autoLayoutCount = 0;
  if (opts.removeAutoLayout) {
    var alList = [];
    collectAutoLayoutNodesPreOrder(targets, alList);
    for (var a = 0; a < alList.length; a++) {
      if (!hiddenSet[alList[a].id]) autoLayoutCount++;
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
    autoLayoutCount: autoLayoutCount,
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

function recordRollbackDetail(stats, text) {
  stats.wholeVerifiedRolledBack++;
  if (stats.wholeRollbackDetails.length < 10) {
    stats.wholeRollbackDetails.push(text);
  }
}

function createBackupSnapshot(node, activeBackups) {
  if (!node || node.removed || typeof node.clone !== 'function') return null;
  try {
    var origParent = node.parent || figma.currentPage;
    if (!origParent || origParent.removed) return null;
    var origIdx = Array.isArray(origParent.children) ? origParent.children.indexOf(node) : -1;
    var snap = {
      origNode: node,
      origId: node.id,
      name: node.name,
      origParent: origParent,
      origIdx: origIdx,
      origVisible: Boolean(node.visible),
      origLocked: Boolean(node.locked),
      origTransform: cloneData(node.relativeTransform),
      backup: null,
      active: false
    };
    var backup = node.clone();
    backup.visible = false;
    if (typeof figma.currentPage.appendChild === 'function') {
      figma.currentPage.appendChild(backup);
    }
    snap.backup = backup;
    snap.active = true;
    if (Array.isArray(activeBackups)) activeBackups.push(snap);
    return snap;
  } catch (eClone) {
    return null;
  }
}

function restoreBackupSnapshot(snap, currentNode) {
  if (!snap || !snap.backup || snap.backup.removed) return currentNode;
  snap.active = false;
  var restoredParent = snap.origParent && !snap.origParent.removed ? snap.origParent : figma.currentPage;
  var insertAt = -1;
  if (currentNode && !currentNode.removed && currentNode.parent === restoredParent) {
    insertAt = restoredParent.children.indexOf(currentNode);
  }
  if (insertAt < 0 && typeof snap.origIdx === 'number' && snap.origIdx >= 0) {
    insertAt = Math.min(snap.origIdx, restoredParent.children.length);
  }
  // Insert backup FIRST so a GROUP parent never becomes empty and auto-deleted by Figma
  if (insertAt >= 0 && typeof restoredParent.insertChild === 'function') {
    restoredParent.insertChild(insertAt, snap.backup);
  } else if (typeof restoredParent.appendChild === 'function') {
    restoredParent.appendChild(snap.backup);
  }
  try {
    snap.backup.relativeTransform = cloneData(snap.origTransform);
  } catch (eRt) {}
  try { snap.backup.visible = snap.origVisible; } catch (eV) {}
  try { snap.backup.locked = snap.origLocked; } catch (eL) {}

  if (currentNode && !currentNode.removed && currentNode !== snap.backup) {
    try { currentNode.remove(); } catch (eRm) {}
  }
  return snap.backup;
}

function cleanupBackupSnapshot(snap) {
  if (!snap) return;
  snap.active = false;
  if (snap.backup && !snap.backup.removed) {
    try {
      snap.backup.remove();
    } catch (eRm) {}
  }
}

async function verifyWholeNodeChange(beforeBox, beforeBytes, afterNode) {
  if (!afterNode || afterNode.removed) {
    return { ok: false, reason: '图层丢失' };
  }
  var afterBox = getRenderBox(afterNode);
  if (!boxesClose(beforeBox, afterBox, 2)) {
    return { ok: false, reason: '尺寸或位置变化' };
  }
  if (!beforeBytes) {
    return { ok: false, reason: '基线导出失败' };
  }
  try {
    var afterBytes = await exportRegionPng(beforeBox, afterNode);
    var cmp = await comparePngViaUI(beforeBytes, afterBytes);
    if (isWholePixelMatch(cmp)) {
      return { ok: true, reason: '' };
    }
    var detail = cmp && cmp.sameSize
      ? '画面像素差异 (maxDiff=' + cmp.maxDiff +
        (typeof cmp.majorDiffPx === 'number' && cmp.majorDiffPx >= 0 ? ', majorPx=' + cmp.majorDiffPx : '') + ')'
      : '导出/尺寸对比失败';
    return { ok: false, reason: detail };
  } catch (eWhole) {
    return { ok: false, reason: '导出/对比失败' };
  }
}

async function convertSingleFrameNode(fr) {
  if (!fr || fr.removed) return { node: null, empty: 0, container: 0 };
  if (fr.children.length === 0) {
    var rect = await convertEmptyFrameToRect(fr);
    return { node: rect, empty: rect ? 1 : 0, container: 0 };
  }
  var grp = await convertContainerFrameToGroup(fr);
  return { node: grp, empty: 0, container: grp ? 1 : 0 };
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
    autoLayoutRemoved: 0,
    imagesDeleted: 0,
    imagesPreservedByVerify: 0,
    pixelVerifiedCovers: 0,
    preservedDetails: [],
    gapFixed: 0,
    emptyFramesConverted: 0,
    containerFramesConverted: 0,
    wholeVerifiedPassed: 0,
    wholeVerifiedRolledBack: 0,
    wholeRollbackDetails: [],
    alignedCount: 0
  };

  var activeBackups = [];
  var verifiedTargetsById = {};

  try {
    // Stage 1: Delete hidden layers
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

    // Stage 2: Remove all Auto Layout per target (with whole-image verification & rollback)
    if (opts.removeAutoLayout) {
      for (var tiAl = 0; tiAl < targets.length; tiAl++) {
        var alTarget = targets[tiAl];
        if (!alTarget || alTarget.removed || isAllHidden(alTarget)) continue;
        var alNodes = [];
        collectAutoLayoutNodesPreOrder([alTarget], alNodes);
        if (alNodes.length === 0) continue;

        var alSnap = null;
        var alBeforeBox = null;
        var alBeforeBytes = null;
        if (opts.verifyPixels) {
          figma.ui.postMessage({
            type: 'progress',
            text: '正在验证去除自动布局 (' + (tiAl + 1) + '/' + targets.length + ')：' + alTarget.name
          });
          alBeforeBox = cloneData(getRenderBox(alTarget));
          try {
            alBeforeBytes = await exportRegionPng(alBeforeBox, alTarget);
          } catch (eAlExp) {
            alBeforeBytes = null;
          }
          if (!alTarget || alTarget.removed || !alTarget.parent || alTarget.parent.removed) {
            continue;
          }
          if (alBeforeBytes) {
            alSnap = createBackupSnapshot(alTarget, activeBackups);
          }
        }

        try {
          var localAlRemoved = 0;
          for (var ai = 0; ai < alNodes.length; ai++) {
            if (removeAutoLayoutFromNode(alNodes[ai])) {
              localAlRemoved++;
            }
          }

          if (opts.verifyPixels && alSnap) {
            var alCheck = await verifyWholeNodeChange(alBeforeBox, alBeforeBytes, alTarget);
            if (alCheck.ok) {
              cleanupBackupSnapshot(alSnap);
              stats.autoLayoutRemoved += localAlRemoved;
              verifiedTargetsById[alTarget.id] = true;
            } else {
              targets[tiAl] = restoreBackupSnapshot(alSnap, alTarget);
              recordRollbackDetail(stats, alSnap.name + '（自动布局）：' + alCheck.reason);
            }
          } else {
            stats.autoLayoutRemoved += localAlRemoved;
          }
        } catch (eAlRun) {
          if (alSnap) {
            targets[tiAl] = restoreBackupSnapshot(alSnap, alTarget);
            recordRollbackDetail(stats, alSnap.name + '（自动布局异常已还原）：' + (eAlRun && eAlRun.message ? eAlRun.message : String(eAlRun)));
          } else {
            throw eAlRun;
          }
        }
      }
    }

    // Stage 3: Delete occluded bottom images (+ cover-level region verification & subpixel seam repair)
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
          text: '正在清理底图验真 (' + (ti + 1) + '/' + occlusionTasks.length + ')：' + cv.name
        });

        var cvBox = cloneData(getRenderBox(cv));
        var cvBeforeBytes = null;
        try {
          cvBeforeBytes = await exportRegionPng(cvBox, cv);
        } catch (expErr) {
          cvBeforeBytes = null;
        }

        if (!cvBeforeBytes) {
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
          var afterBytes = await exportRegionPng(cvBox, cv);
          var cmp = await comparePngViaUI(cvBeforeBytes, afterBytes);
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
          verifiedTargetsById[cv.id] = true;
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
            var afterSingle = await exportRegionPng(cvBox, cv);
            var cmpSingle = await comparePngViaUI(cvBeforeBytes, afterSingle);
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
        if (deletedAnyInFallback) {
          stats.pixelVerifiedCovers++;
          verifiedTargetsById[cv.id] = true;
        }
      }
    }

    // Stage 4: Convert frames per target (+ staged whole-image verify & per-frame fallback)
    if (opts.convertFrames) {
      for (var tiFr = 0; tiFr < targets.length; tiFr++) {
        var fTarget = targets[tiFr];
        if (!fTarget || fTarget.removed || isAllHidden(fTarget)) continue;

        var targetFrames = [];
        collectFramesPostOrder([fTarget], targetFrames);
        if (targetFrames.length === 0) continue;

        if (!opts.verifyPixels) {
          var noVerifyRoot = fTarget;
          for (var fi0 = 0; fi0 < targetFrames.length; fi0++) {
            var fr0 = targetFrames[fi0];
            if (fr0.removed) continue;
            var conv0 = await convertSingleFrameNode(fr0);
            if (conv0.node) {
              if (fr0 === noVerifyRoot) noVerifyRoot = conv0.node;
              stats.emptyFramesConverted += conv0.empty;
              stats.containerFramesConverted += conv0.container;
            }
          }
          targets[tiFr] = noVerifyRoot;
          continue;
        }

        figma.ui.postMessage({
          type: 'progress',
          text: '正在截取转换基线 (' + (tiFr + 1) + '/' + targets.length + ')：' + fTarget.name
        });
        var fBeforeBox = cloneData(getRenderBox(fTarget));
        var fBeforeBytes = null;
        try {
          fBeforeBytes = await exportRegionPng(fBeforeBox, fTarget);
        } catch (eFrExp) {
          fBeforeBytes = null;
        }
        if (!fTarget || fTarget.removed || !fTarget.parent || fTarget.parent.removed) {
          continue;
        }
        var fSnap = fBeforeBytes ? createBackupSnapshot(fTarget, activeBackups) : null;

        var fastRoot = fTarget;
        var fastEmpty = 0;
        var fastContainer = 0;
        var fastErr = null;
        try {
          for (var fi = 0; fi < targetFrames.length; fi++) {
            var fr = targetFrames[fi];
            if (!fr || fr.removed) continue;
            var conv = await convertSingleFrameNode(fr);
            if (conv.node) {
              if (fr === fastRoot) fastRoot = conv.node;
              fastEmpty += conv.empty;
              fastContainer += conv.container;
            }
          }
        } catch (eFast) {
          fastErr = eFast;
        }

        if (!fSnap) {
          if (fastErr) throw fastErr;
          targets[tiFr] = fastRoot;
          stats.emptyFramesConverted += fastEmpty;
          stats.containerFramesConverted += fastContainer;
          continue;
        }

        var wholeCheck;
        if (fastErr) {
          wholeCheck = { ok: false, reason: '转换异常 (' + (fastErr && fastErr.message ? fastErr.message : String(fastErr)) + ')' };
        } else {
          figma.ui.postMessage({
            type: 'progress',
            text: '正在整图验真 (' + (tiFr + 1) + '/' + targets.length + ')：' + fSnap.name
          });
          wholeCheck = await verifyWholeNodeChange(fBeforeBox, fBeforeBytes, fastRoot);
        }
        if (wholeCheck.ok) {
          cleanupBackupSnapshot(fSnap);
          targets[tiFr] = fastRoot;
          stats.emptyFramesConverted += fastEmpty;
          stats.containerFramesConverted += fastContainer;
          delete verifiedTargetsById[fTarget.id];
          verifiedTargetsById[fastRoot.id] = true;
          continue;
        }

        // Fast-path failed: restore pre-Stage-4 snapshot (Stages 1-3 stay intact!)
        var restoredRoot = restoreBackupSnapshot(fSnap, fastRoot);
        if (targetFrames.length <= 1) {
          targets[tiFr] = restoredRoot;
          delete verifiedTargetsById[fTarget.id];
          recordRollbackDetail(stats, fSnap.name + '：' + wholeCheck.reason);
          continue;
        }

        // Multi-frame target: fall back to verifying one frame at a time (post-order)
        var subFrames = [];
        collectFramesPostOrder([restoredRoot], subFrames);
        var currRoot = restoredRoot;
        var fbEmpty = 0;
        var fbContainer = 0;

        for (var sf = 0; sf < subFrames.length; sf++) {
          var subFr = subFrames[sf];
          if (!subFr || subFr.removed || !subFr.parent || subFr.parent.removed) continue;
          figma.ui.postMessage({
            type: 'progress',
            text: '正在逐画框验真 (' + (sf + 1) + '/' + subFrames.length + ')：' + subFr.name
          });

          var subBox = cloneData(getRenderBox(subFr));
          var subBefore = null;
          try {
            subBefore = await exportRegionPng(subBox, subFr);
          } catch (eSubExp) {
            subBefore = null;
          }
          if (!subFr || subFr.removed || !subFr.parent || subFr.parent.removed) continue;
          var subSnap = subBefore ? createBackupSnapshot(subFr, activeBackups) : null;

          var subConv = { node: null, empty: 0, container: 0 };
          var subErr = null;
          try {
            subConv = await convertSingleFrameNode(subFr);
          } catch (eSubConv) {
            subErr = eSubConv;
          }

          if (!subSnap) {
            if (subErr) throw subErr;
            if (subConv.node) {
              if (subFr === currRoot) currRoot = subConv.node;
              fbEmpty += subConv.empty;
              fbContainer += subConv.container;
            }
            continue;
          }

          var subCheck = subErr
            ? { ok: false, reason: '转换异常 (' + (subErr && subErr.message ? subErr.message : String(subErr)) + ')' }
            : await verifyWholeNodeChange(subBox, subBefore, subConv.node);
          if (subCheck.ok) {
            cleanupBackupSnapshot(subSnap);
            if (subConv.node) {
              if (subFr === currRoot) currRoot = subConv.node;
              fbEmpty += subConv.empty;
              fbContainer += subConv.container;
            }
          } else {
            var restoredSub = restoreBackupSnapshot(subSnap, subConv.node);
            if (subFr === currRoot) currRoot = restoredSub;
            recordRollbackDetail(stats, subSnap.name + '（已保留原画框，避免渲染差异：' + subCheck.reason + '）');
          }
        }

        targets[tiFr] = currRoot;
        stats.emptyFramesConverted += fbEmpty;
        stats.containerFramesConverted += fbContainer;
        delete verifiedTargetsById[fTarget.id];
        if (fbEmpty + fbContainer > 0) {
          verifiedTargetsById[currRoot.id] = true;
        }
      }
      targets = targets.filter(function (n) { return n && !n.removed; });
    }

    if (opts.verifyPixels) {
      var extraIds = Object.keys(verifiedTargetsById);
      for (var ei = 0; ei < extraIds.length; ei++) {
        if (verifiedTargetsById[extraIds[ei]]) stats.wholeVerifiedPassed++;
      }
    }

    if (opts.scope === 'selection' && targets.length > 0 && (opts.convertFrames || stats.wholeVerifiedRolledBack > 0)) {
      figma.currentPage.selection = targets;
    }
  } finally {
    for (var clEnd = 0; clEnd < activeBackups.length; clEnd++) {
      var stSnap = activeBackups[clEnd];
      var bk = stSnap && stSnap.active ? stSnap.backup : null;
      if (bk && !bk.removed) {
        try {
          bk.remove();
        } catch (eClean) {}
      }
    }
  }

  // Stage 5: Grid alignment
  if (opts.alignGrid) {
    stats.alignedCount = alignToGrid(targets, opts);
  }

  figma.notify(
    '完成：删隐藏 ' + stats.hiddenDeleted +
    '，去自动布局 ' + stats.autoLayoutRemoved +
    '，删底图 ' + stats.imagesDeleted +
    (stats.imagesPreservedByVerify ? '（保留 ' + stats.imagesPreservedByVerify + '）' : '') +
    '，转矩形 ' + stats.emptyFramesConverted +
    '，转组 ' + stats.containerFramesConverted +
    (opts.verifyPixels ? '，整图验真 ' + stats.wholeVerifiedPassed + ' 通过' + (stats.wholeVerifiedRolledBack ? '/' + stats.wholeVerifiedRolledBack + ' 回滚' : '') : '') +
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
        changedPx: typeof msg.changedPx === 'number' ? msg.changedPx : -1,
        majorDiffPx: typeof msg.majorDiffPx === 'number' ? msg.majorDiffPx : -1,
        totalPx: typeof msg.totalPx === 'number' ? msg.totalPx : 0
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
    if (isRunning) {
      figma.notify('正在执行中，请等待当前任务完成。');
      return;
    }
    isRunning = true;
    try {
      var rRes = await runExecute(msg.options || {});
      figma.ui.postMessage({ type: 'result', data: rRes });
      postSelectionInfo();
    } catch (err) {
      var errMsg = err && err.message ? err.message : String(err);
      figma.notify('执行失败：' + errMsg, { error: true });
      figma.ui.postMessage({ type: 'result', data: { error: errMsg } });
    } finally {
      isRunning = false;
    }
  }
};
