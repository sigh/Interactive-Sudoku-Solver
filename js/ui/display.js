const {
  createSvgElement,
  deferUntilAnimationFrame,
  clearDOMNode,
  copyToClipboard,
  isIterable,
  MultiMap,
  setIntersectSize,
  setSvgAttrs,
} = await import('../util.js' + self.VERSION_PARAM);
const { toShortSolution } = await import('../sudoku_parser.js' + self.VERSION_PARAM);
const { CellGeometry, CellGraph, GEOMETRY_9x9 } = await import('../cell_geometry.js' + self.VERSION_PARAM);

const svgPath = (d, attrs) => {
  const path = createSvgElement('path');
  path.setAttribute('d', d);
  setSvgAttrs(path, attrs);
  return path;
};

export const svgPolyline = (coords) => {
  const parts = [];
  for (const c of coords) {
    parts.push('L', ...c);
  }
  parts[0] = 'M';
  return svgPath(parts.join(' '), { fill: 'transparent' });
};

export const svgText = (str, x, y, cls) => {
  const text = createSvgElement('text');
  if (str !== null) text.appendChild(document.createTextNode(str));
  text.setAttribute('class', cls);
  text.setAttribute('x', x);
  text.setAttribute('y', y);
  return text;
};

export const svgCircle = ([x, y], radius) => {
  const circle = createSvgElement('circle');
  circle.setAttribute('cx', x);
  circle.setAttribute('cy', y);
  circle.setAttribute('r', radius);
  return circle;
};

export const svgCellSquare = ([x, y]) => {
  const cellWidth = DisplayItem.CELL_SIZE;
  const path = createSvgElement('path');
  const directions = [
    'M', x - cellWidth / 2 + 1, y - cellWidth / 2 + 1,
    'l', 0, cellWidth,
    'l', cellWidth, 0,
    'l', 0, -cellWidth,
    'l', -cellWidth, 0,
  ];
  path.setAttribute('d', directions.join(' '));
  return path;
};

const applyGridOffset = (elem) => {
  const padding = DisplayItem.SVG_PADDING;
  elem.setAttribute('transform', `translate(${padding},${padding})`);
};

const NO_EDGES = [null, null, null, null];

// Draw border segments at an intersection point where four cells meet.
//
//   tl | tr        The border is drawn between cells that are
//   ---+---        inside the region and cells that are outside.
//   bl | br
//
// g         - SVG group to append path elements to.
// tl/tr/bl/br - Whether each adjacent cell is in the region.
// x, y      - Pixel coordinates of the intersection point.
// cornerCut - Add a chamfer where two diagonal cells meet (count=2).
// inset     - Pixel offset to shrink the border inward.
const drawIntersection = (g, tl, tr, bl, br, x, y, cornerCut, inset) => {
  const count = tl + tr + bl + br;
  if (count === 0 || count === 4) return;

  const half = DisplayItem.CELL_SIZE / 2;

  if (count === 1 || count === 3) {
    // Corner (90° or 270°)
    const insetX = (count === 1 ? (tl || bl) : (tl && bl)) ? -1 : 1;
    const insetY = (count === 1 ? (tl || tr) : (tl && tr)) ? -1 : 1;
    const edgeDir = count === 1 ? 1 : -1;
    const cx = x + inset * insetX;
    const cy = y + inset * insetY;
    g.appendChild(svgPolyline([
      [x + half * insetX * edgeDir, cy],
      [cx, cy],
      [cx, y + half * insetY * edgeDir],
    ]));
    return;
  }

  // count === 2: diagonal or straight

  // Diagonal: two paths with corner cuts
  if (tl !== tr && tl !== bl) {
    const DIAGONAL_CORNER_CUT_SIZE = 10;  // Size of corner cut for diagonal bridges

    const d = (tl && br) ? -1 : 1;
    const cut = cornerCut ? DIAGONAL_CORNER_CUT_SIZE : 0;
    const x1 = x + inset * d;
    const y1 = y + inset;
    g.appendChild(svgPolyline([
      [x1, y - half],
      [x1, y1 - cut],
      [x1 - d * cut, y1],
      [x - d * half, y1],
    ]));
    const x2 = x - inset * d;
    const y2 = y - inset;
    g.appendChild(svgPolyline([
      [x + d * half, y2],
      [x2 + d * cut, y2],
      [x2, y2 + cut],
      [x2, y + half],
    ]));
    return;
  }

  // Straight edge
  const isHorizontal = (tl === tr);
  const insetDir = tl ? -1 : 1;
  if (isHorizontal) {
    const yOff = inset * insetDir;
    g.appendChild(svgPolyline([
      [x - half, y + yOff],
      [x + half, y + yOff],
    ]));
  } else {
    const xOff = inset * insetDir;
    g.appendChild(svgPolyline([
      [x + xOff, y - half],
      [x + xOff, y + half],
    ]));
  }
};

// Draw a border around the region covered by cellSet, as an SVG group of
// path segments. cornerCut chamfers diagonal bridges; inset shrinks inward.
export const makeRegionBorder = (cellSet, geometry, cellPositioner, cornerCut, inset = 0) => {
  const g = createSvgElement('g');
  const seen = new Set();
  const graph = geometry.cellGraph();
  const half = DisplayItem.CELL_SIZE / 2;
  const { LEFT, RIGHT, UP, DOWN } = CellGraph;

  for (const cell of cellSet) {
    const [cx, cy] = cellPositioner.cellCenter(cell);
    const edges = graph.cellEdges(cell);
    const lCell = edges[LEFT];
    const rCell = edges[RIGHT];
    const uCell = edges[UP];
    const dCell = edges[DOWN];
    const uEdges = uCell !== null ? graph.cellEdges(uCell) : NO_EDGES;
    const dEdges = dCell !== null ? graph.cellEdges(dCell) : NO_EDGES;

    //   tl | tr    Each corner is where four cells meet.
    //   ---+---    Neighbors are resolved via cellEdges;
    //   bl | br    diagonals via the neighbor's edges.
    for (const [ix, iy, tlCell, trCell, blCell, brCell] of [
      [cx - half, cy - half, uEdges[LEFT], uCell, lCell, cell],
      [cx + half, cy - half, uCell, uEdges[RIGHT], cell, rCell],
      [cx - half, cy + half, lCell, cell, dEdges[LEFT], dCell],
      [cx + half, cy + half, cell, rCell, dCell, dEdges[RIGHT]],
    ]) {
      // Deduplicate shared intersections using a cell-index key.
      // Each cell is the BR of exactly one intersection (its top-left
      // corner), BL of one (top-right), etc. The offset distinguishes
      // which position the keying cell occupies.
      const key = brCell !== null ? (brCell << 2)
        : blCell !== null ? (blCell << 2) + 1
          : trCell !== null ? (trCell << 2) + 2
            : (tlCell << 2) + 3;
      if (seen.has(key)) continue;
      seen.add(key);
      drawIntersection(
        g,
        cellSet.has(tlCell), cellSet.has(trCell),
        cellSet.has(blCell), cellSet.has(brCell),
        ix, iy, cornerCut, inset);
    }
  }

  return g;
};

export class DisplayItem {
  static SVG_PADDING = 29;
  static CELL_SIZE = 52;

  constructor(svg, cellPositioner = null) {
    this._svg = svg;
    this._geometry = null;
    this._cellPositioner = cellPositioner;
    applyGridOffset(svg);
  }

  reshape(geometry) { this._geometry = geometry; }

  getSvg() { return this._svg; }

  clear() { clearDOMNode(this._svg); }

  cellCenter(cellIndex) {
    return this._cellPositioner.cellCenter(cellIndex);
  }

  cellIdCenter(cellId) {
    return this._cellPositioner.cellIdCenter(cellId);
  }

  _makeCellSquare(cellIndex) {
    const center = this.cellCenter(cellIndex);
    return center ? svgCellSquare(center) : null;
  }
}

export class CellValueRenderer {
  static MULTI_VALUE_CLASS = 'cell-multi-value';
  static SINGLE_VALUE_CLASS = 'cell-single-value';

  constructor(multiValueFn = null) {
    this._multiValueFn = multiValueFn || (v => v);
    this._valueMap = [];
    this._valueOffsets = [];
  }

  reshape(geometry) {
    this._valueMap = [];
    for (let v of geometry.allValues()) {
      this._valueMap[v] = this._multiValueFn(v);
    }

    this._valueOffsets = this._calculateMultiValueLayout(geometry);
  }

  _calculateMultiValueLayout(geometry) {
    // Pre-compute multi-value layout parameters.

    // Note: font size is not quite the same to allow for larger gaps in the
    // large grid.
    const fontSize = geometry.numValues <= GEOMETRY_9x9.numValues ? 15 : 10;
    const fontWidth = fontSize * 0.6;
    const lineHeight = fontSize + 2;
    const valuesPerLine = Math.ceil(Math.sqrt(geometry.numValues));
    const yOffset = -DisplayItem.CELL_SIZE / 2 + fontSize;
    const totalWidth = (valuesPerLine * 2 - 1) * fontWidth;
    const xOffset = (-totalWidth + fontWidth) / 2;
    // Position offsets indexed by value.
    const minValue = geometry.minValue();
    const valueOffsets = [];
    for (let i = 0; i < geometry.numValues; i++) {
      const v = minValue + i;
      const col = i % valuesPerLine;
      const row = i / valuesPerLine | 0;
      valueOffsets[v] = [
        xOffset + col * 2 * fontWidth,
        yOffset + row * lineHeight,
      ];
    }
    return valueOffsets;
  }

  makeValue(cellIndex, [x, y], value, colorFn = null) {
    if (isIterable(value)) {
      const valueMap = this._valueMap;
      const valueOffsets = this._valueOffsets;

      const g = createSvgElement('g');
      g.classList.add(this.constructor.MULTI_VALUE_CLASS);
      for (const v of value) {
        const [dx, dy] = valueOffsets[v];
        const text = createSvgElement('text');
        text.setAttribute('x', x + dx);
        text.setAttribute('y', y + dy);
        const color = colorFn?.(cellIndex, v);
        if (color) text.setAttribute('fill', color);
        text.textContent = valueMap[v];
        g.append(text);
      }
      return g;
    }

    if (value != null) {
      const text = svgText(
        value, x, y + 2, this.constructor.SINGLE_VALUE_CLASS);
      const color = colorFn?.(cellIndex, value);
      if (color) text.setAttribute('fill', color);
      return text;
    }
    return null;
  }
}

export class CellValueDisplay extends DisplayItem {
  constructor(svg, cellPositioner, multiValueFn = null) {
    super(svg, cellPositioner);
    this._renderer = new CellValueRenderer(multiValueFn);
  }

  reshape(geometry) {
    super.reshape(geometry);
    this._renderer.reshape(geometry);
  }

  renderGridValues(grid, colorFn) {
    this.clear();
    const svg = this.getSvg();

    for (let i = 0; i < grid.length; i++) {
      const value = grid[i];
      if (value == null) continue;
      const pos = this.cellCenter(i);
      if (!pos) continue;
      svg.append(this._renderer.makeValue(i, pos, value, colorFn));
    }
  }
}

export class ColorPicker {
  // Default color list.
  static COLOR_LIST = [
    'teal',
    'red',
    'orange',
    'purple',
    'deeppink',
    'brown',
    'dodgerblue',
    'black',
    'olive',
  ];

  constructor(colors = ColorPicker.COLOR_LIST) {
    this._colors = colors;
    this._itemState = new Map();
    this._keyToItems = new MultiMap();
  }

  // Pick a color not used by any registered item.
  pickColor() {
    const avoidColors = new Set();
    for (const state of this._itemState.values()) {
      avoidColors.add(state.color);
    }
    return this._firstUnusedColor(avoidColors);
  }

  // Reuse the color already assigned to `key`, or pick an unused color.
  pickForKey(key) {
    const existing = this._keyToItems.get(key);
    if (existing.length) {
      return this._itemState.get(existing[0]).color;
    }
    return this.pickColor();
  }

  // Pick a color not used by any item registered under `avoidKeys`.
  pickAvoiding(avoidKeys) {
    const avoidColors = new Set();
    for (const key of avoidKeys) {
      for (const item of this._keyToItems.get(key)) {
        avoidColors.add(this._itemState.get(item).color);
      }
    }
    return this._firstUnusedColor(avoidColors);
  }

  _firstUnusedColor(avoidColors) {
    for (const color of this._colors) {
      if (!avoidColors.has(color)) return color;
    }
    return ColorPicker._randomColor();
  }

  static _randomColor() {
    return `rgb(${Math.random() * 255 | 0},${Math.random() * 255 | 0},${Math.random() * 255 | 0})`;
  }

  addItem(item, color, keys = []) {
    if (this._itemState.has(item)) this.removeItem(item);

    const keySet = new Set(keys);
    this._itemState.set(item, { color, keys: keySet });
    for (const key of keySet) {
      this._keyToItems.add(key, item);
    }
  }

  removeItem(item) {
    const state = this._itemState.get(item);
    if (!state) return false;

    for (const key of state.keys) {
      this._keyToItems.delete(key, item);
    }
    this._itemState.delete(item);
    return true;
  }

  clear() {
    this._itemState.clear();
    this._keyToItems.clear();
  }
}

export class DisplayContainer {
  constructor(container) {
    const svg = createSvgElement('svg');

    this._mainSvg = svg;
    container.append(svg);

    this._cellPositioner = new CellPositioner();

    this._highlightDisplay = new HighlightDisplay(
      this.getNewGroup('highlight-group'), this._cellPositioner);

    this._onRemoveVarCellGroup = null;
    this._varCellDisplay = new VarCellDisplay(
      this.getNewGroup('var-cell-group'),
      (prefix) => this._onRemoveVarCellGroup?.(prefix));

    this._clickInterceptor = new ClickInterceptor(this._cellPositioner);
    container.append(this._clickInterceptor.getSvg());
  }

  reshape(geometry) {
    const padding = DisplayItem.SVG_PADDING;
    const width = DisplayItem.CELL_SIZE * geometry.numCols + padding * 2;
    const height = DisplayItem.CELL_SIZE * geometry.numRows + padding * 2;
    this._baseWidth = width;
    this._baseHeight = height;
    this._mainSvg.setAttribute('height', height);
    this._mainSvg.setAttribute('width', width);
    this._mainSvg.setAttribute(
      'class',
      geometry.numValues <= GEOMETRY_9x9.numValues
        ? 'grid-size-small' : 'grid-size-large');

    this._cellPositioner.reshape(geometry);
    this._highlightDisplay.reshape(geometry);
    this._clickInterceptor.reshape(geometry);
    this._updateVarCells(geometry.varCellGroups());

    geometry.onVarCellsChanged(
      () => this._updateVarCells(geometry.varCellGroups()));
  }

  _setExtraSize(extraWidth, extraHeight) {
    this._mainSvg.setAttribute('width', this._baseWidth + extraWidth);
    this._mainSvg.setAttribute('height', this._baseHeight + extraHeight);
  }

  toggleLayoutView(enable) {
    this._mainSvg.classList.toggle('layout-view', enable);
  }

  getCellPositioner() { return this._cellPositioner; }

  _updateVarCells(groups) {
    const result = this._cellPositioner.setVarCellGroups(groups);
    this._setExtraSize(result.extraWidth, result.extraHeight);
    this._varCellDisplay.render(result.layout);
    this._clickInterceptor.setVarCellLayout(result);
  }

  createCellHighlighter(cssClass) {
    return new CellHighlighter(this._highlightDisplay, cssClass);
  }

  createRegionHighlighter(cssClass, inset = 0) {
    return new RegionHighlighter(this._highlightDisplay, cssClass, inset);
  }

  getNewGroup(groupClass) {
    const group = createSvgElement('g');
    group.classList.add(groupClass);
    this._mainSvg.append(group);
    return group;
  }

  addElement(element) {
    this._mainSvg.append(element);
  }

  getClickInterceptor() {
    return this._clickInterceptor
  }

  onVarCellRemove(callback) {
    this._onRemoveVarCellGroup = callback;
  }
}

class ClickInterceptor {
  constructor(cellPositioner) {
    const svg = createSvgElement('svg');
    svg.classList.add('click-interceptor-svg');
    svg.setAttribute('pointer-events', 'none');

    this._svg = svg;
    this._geometry = null;
    this._cellPositioner = cellPositioner;

    // Note: SVG transform won't work here because this is a DOM element
    // not an element inside the svg (breaks in Safari).
    const padding = DisplayItem.SVG_PADDING;
    svg.style.transform = `translate(${padding}px,${padding}px)`;

    this._gridRect = createSvgElement('rect');
    this._gridRect.setAttribute('fill', 'transparent');
    this._gridRect.setAttribute('pointer-events', 'all');
    svg.appendChild(this._gridRect);

    this._varCellRects = [];
  }

  getSvg() { return this._svg; }

  reshape(geometry) {
    this._geometry = geometry;

    const width = DisplayItem.CELL_SIZE * geometry.numCols;
    this._gridWidth = width;
    this._gridHeight = DisplayItem.CELL_SIZE * geometry.numRows;
    const svg = this._svg;
    svg.setAttribute('height', this._gridHeight);
    svg.setAttribute('width', width);

    this._gridRect.setAttribute('width', width);
    this._gridRect.setAttribute('height', this._gridHeight);

    this._clearVarCellRects();
  }

  setVarCellLayout({ extraWidth, extraHeight, layout }) {
    this._clearVarCellRects();
    const svg = this._svg;
    const cellSize = DisplayItem.CELL_SIZE;

    for (const { columns, rows, y } of layout) {
      const rect = createSvgElement('rect');
      rect.setAttribute('x', 0);
      rect.setAttribute('y', y);
      rect.setAttribute('width', columns * cellSize);
      rect.setAttribute('height', rows * cellSize);
      rect.setAttribute('fill', 'transparent');
      rect.setAttribute('pointer-events', 'all');
      svg.appendChild(rect);
      this._varCellRects.push(rect);
    }

    svg.setAttribute('width', this._gridWidth + extraWidth);
    svg.setAttribute('height', this._gridHeight + extraHeight);
  }

  _clearVarCellRects() {
    for (const rect of this._varCellRects) rect.remove();
    this._varCellRects = [];
  }

  cellAt(x, y) {
    const cellIndex = this._cellPositioner.cellIndexAt(x, y);
    if (cellIndex === null) return null;
    return this._geometry.makeCellIdFromIndex(cellIndex);
  }

  cellIdCenter(cellId) {
    return this._cellPositioner.cellIdCenter(cellId);
  }
}

export class InfoTextDisplay extends DisplayItem {
  setText(cellId, str) {
    const center = this.cellIdCenter(cellId);
    if (!center) return;
    const half = DisplayItem.CELL_SIZE / 2;
    const [x, y] = center;
    this._svg.append(svgText(str, x - half + 2, y + half - 2, 'info-overlay-item'));
  }
}


export class SolutionDisplay extends CellValueDisplay {
  static GIVENS_MASK_ID = 'givens-mask';

  constructor(svg, copyElem, cellPositioner) {
    super(svg, cellPositioner);
    this._currentSolution = [];

    this.setSolution = deferUntilAnimationFrame(this.setSolution.bind(this));
    this._copyElem = copyElem || null;
    if (this._copyElem) {
      this._copyElem.onclick = () => {
        const solutionText = toShortSolution(this._currentSolution, this._geometry);
        copyToClipboard(solutionText, this._copyElem);
      };
    }

    svg.setAttribute('mask', `url(#${SolutionDisplay.GIVENS_MASK_ID})`);
  }

  reshape(geometry) {
    this.setSolution.cancel();
    this._currentSolution = [];
    this.clear();
    if (this._copyElem) this._copyElem.disabled = true;
    super.reshape(geometry);
  }

  // Display solution on grid.
  //  - If solution cell contains a container then it will be displayed as
  //    pencilmarks.
  //  - colorFn(cellIndex, value): optional function returning color for a candidate.
  setSolution(solution, colorFn) {
    solution = solution || [];
    this._currentSolution = solution.slice();

    // If we have no solution, just hide it instead.
    // However, we wait a bit so that we don't flicker if the solution is updated
    // again immediately.
    if (!solution.length) {
      window.setTimeout(() => {
        // Ensure there is still no solution.
        if (this._currentSolution.length === 0) {
          this.clear();
          if (this._copyElem) this._copyElem.disabled = true;
        }
      }, 10);
      return;
    }

    this.renderGridValues(solution, colorFn);

    if (this._copyElem) {
      const numGridCells = this._geometry.numGridCells;
      this._copyElem.disabled = solution.length < numGridCells || !solution
        .slice(0, numGridCells)
        .every(v => v != null && isFinite(v));
    }
  }
}

export class HighlightDisplay extends DisplayItem {
  constructor(svg, cellPositioner) {
    super(svg, cellPositioner);
    this._groups = new Map();
  }

  static makeRadialGradient(id) {
    const gradient = createSvgElement('radialGradient');
    gradient.id = id;

    let stop;

    stop = createSvgElement('stop');
    stop.setAttribute('offset', '70%');
    stop.setAttribute('stop-opacity', '0');
    stop.setAttribute('stop-color', 'rgb(0,255,0)');
    gradient.append(stop);

    stop = createSvgElement('stop');
    stop.setAttribute('offset', '100%');
    stop.setAttribute('stop-opacity', '1');
    stop.setAttribute('stop-color', 'rgb(0,255,0)');
    gradient.append(stop);

    return gradient;
  }

  _getGroup(cssClass) {
    if (this._groups.has(cssClass)) return this._groups.get(cssClass);

    const group = createSvgElement('g');
    group.classList.add(cssClass);
    this._svg.append(group);
    this._groups.set(cssClass, group);

    return group;
  }

  highlightCell(cellId, cssClass) {
    const parsed = this._geometry.parseCellId(cellId);
    const path = this._makeCellSquare(parsed.cellIndex);
    if (!path) return null;

    const svg = cssClass ? this._getGroup(cssClass) : this._svg;

    svg.appendChild(path);

    return path;
  }

  // Draw a single border around the region covered by cellIds (cf. how
  // BorderedRegion constraints are drawn), returning the element for removal.
  highlightRegion(cellIds, cssClass, inset = 0) {
    const cellSet = new Set();
    for (const id of cellIds) {
      const cell = this._geometry.parseCellId(id).cellIndex;
      if (this.cellCenter(cell)) cellSet.add(cell);
    }
    const region = makeRegionBorder(
      cellSet, this._geometry, this._cellPositioner, /* cornerCut= */ true, inset);
    // Shade the interior, behind the border.
    for (const cell of cellSet) {
      const square = this._makeCellSquare(cell);
      square.setAttribute('stroke', 'none');
      region.insertBefore(square, region.firstChild);
    }
    if (cssClass) region.classList.add(cssClass);
    this._svg.append(region);
    return region;
  }

  removeHighlight(path) {
    path.parentNode.removeChild(path);
  }
}

// Path data for a block of `count` cells in `columns` at the origin; the
// last row may be partial.
const cellBlockLines = (count, columns) => {
  const cellSize = DisplayItem.CELL_SIZE;
  const rows = Math.ceil(count / columns);
  const lastRowCols = ((count - 1) % columns) + 1;
  const height = rows * cellSize;

  const lines = [];
  for (let col = 1; col < columns; col++) {
    const x = col * cellSize;
    lines.push(`M${x},0V${col < lastRowCols ? height : height - cellSize}`);
  }
  for (let row = 1; row < rows; row++) {
    const width = (row === rows - 1 ? lastRowCols : columns) * cellSize;
    lines.push(`M0,${row * cellSize}H${width}`);
  }
  return lines.join('');
};

const cellBlockBorder = (count, columns) => {
  const cellSize = DisplayItem.CELL_SIZE;
  const rows = Math.ceil(count / columns);
  const lastRowWidth = (((count - 1) % columns) + 1) * cellSize;
  const topWidth = rows > 1 ? columns * cellSize : lastRowWidth;
  return `M0,0h${topWidth}v${(rows - 1) * cellSize}` +
    `h${lastRowWidth - topWidth}v${cellSize}h${-lastRowWidth}Z`;
};

export class GridDisplay extends DisplayItem {
  static STYLE = { 'stroke': 'rgb(150, 150, 150)', 'stroke-width': 1 };

  constructor(svg) {
    super(svg);
    setSvgAttrs(svg, GridDisplay.STYLE);
  }

  reshape(geometry) {
    super.reshape(geometry);
    this.clear();

    this.getSvg().append(svgPath(
      cellBlockLines(geometry.numGridCells, geometry.numCols),
      { fill: 'none' }));
  }
}

export class BorderDisplay extends DisplayItem {
  static STYLE = { 'stroke': 'rgb(0, 0, 0)', 'stroke-width': 2 };

  constructor(svg, fill) {
    super(svg);
    setSvgAttrs(svg, BorderDisplay.STYLE);

    this._fill = fill;
  }

  reshape(geometry) {
    super.reshape(geometry);
    this.clear();

    this.getSvg().append(svgPath(
      cellBlockBorder(geometry.numGridCells, geometry.numCols),
      { fill: this._fill || 'none' }));
  }
}

const renderCellBlock = (count, columns) => {
  const g = createSvgElement('g');
  g.setAttribute('fill', 'none');
  g.append(svgPath(cellBlockLines(count, columns),
    { 'stroke': 'rgb(180, 180, 180)', 'stroke-width': 1 }));
  g.append(svgPath(cellBlockBorder(count, columns),
    { 'stroke': 'rgb(100, 100, 100)', 'stroke-width': 1.5 }));
  return g;
};

export class ChaosRegionBorderDisplay extends DisplayItem {
  static BORDER_COLOR = 'rgb(0, 100, 255)';
  static IN_PROGRESS_BORDER_WIDTH = 2;
  static COMPLETE_BORDER_WIDTH = 3;

  constructor(svg, cellPositioner) {
    super(svg, cellPositioner);
    svg.setAttribute('stroke', this.constructor.BORDER_COLOR);
    svg.setAttribute('stroke-width', this.constructor.IN_PROGRESS_BORDER_WIDTH);
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('fill', 'none');
  }

  reshape(geometry) {
    super.reshape(geometry);
    this.clear();
  }

  setSolution(solution, searchComplete = false) {
    this.clear();
    if (!solution?.length) return;
    this.getSvg().setAttribute('stroke-width', searchComplete
      ? this.constructor.COMPLETE_BORDER_WIDTH
      : this.constructor.IN_PROGRESS_BORDER_WIDTH);

    const regionCells = this._geometry.varCellsForGroup('CC');
    if (!regionCells || regionCells.length !== this._geometry.numGridCells) return;
    const graph = this._geometry.cellGraph();

    for (let cell = 0; cell < this._geometry.numGridCells; cell++) {
      const right = graph.adjacent(cell, CellGraph.RIGHT);
      if (right !== null) this._drawBorderIfDisjoint(solution, regionCells, cell, right);
      const down = graph.adjacent(cell, CellGraph.DOWN);
      if (down !== null) this._drawBorderIfDisjoint(solution, regionCells, cell, down);
    }
  }

  _drawBorderIfDisjoint(solution, regionCells, cellA, cellB) {
    if (!this._regionValuesAreDisjoint(
      solution[regionCells[cellA]], solution[regionCells[cellB]])) return;

    this.getSvg().append(
      this._makeCellBorder(cellA, cellB),
      this._makeCellBorder(regionCells[cellA], regionCells[cellB]));
  }

  _regionValuesAreDisjoint(valueA, valueB) {
    if (!isIterable(valueA)) {
      if (!isIterable(valueB)) return valueA !== valueB;
      return !valueB.has(valueA);
    }
    if (!isIterable(valueB)) return !valueA.has(valueB);
    return setIntersectSize(valueA, valueB) === 0;
  }

  _makeCellBorder(cellA, cellB) {
    const [xA, yA] = this.cellCenter(cellA);
    const [xB, yB] = this.cellCenter(cellB);
    const cellSize = DisplayItem.CELL_SIZE;
    const x = (xA + xB) / 2;
    const y = (yA + yB) / 2;

    if (xA === xB) {
      return svgPolyline([[x - cellSize / 2, y], [x + cellSize / 2, y]]);
    }
    return svgPolyline([[x, y - cellSize / 2], [x, y + cellSize / 2]]);
  }
}

export class YinYangShadingDisplay extends DisplayItem {
  // A light version of the .solution-group value color.
  static FILL_COLOR = 'rgba(0, 128, 255, 0.15)';

  constructor(svg, cellPositioner) {
    super(svg, cellPositioner);
    svg.setAttribute('fill', this.constructor.FILL_COLOR);
    svg.setAttribute('stroke', 'none');
  }

  reshape(geometry) {
    super.reshape(geometry);
    this.clear();
  }

  setSolution(solution) {
    this.clear();
    if (!solution?.length) return;

    const geometry = this._geometry;
    let shadeCells = null;
    if (geometry.gridType !== CellGeometry.YIN_YANG_GRID_TYPE) {
      shadeCells = geometry.varCellsForGroup('YY');
      if (!shadeCells || shadeCells.length !== geometry.numGridCells) return;
    }

    const shaded = geometry.minValue();
    for (let cell = 0; cell < geometry.numGridCells; cell++) {
      const shadeCell = shadeCells ? shadeCells[cell] : cell;
      const value = solution[shadeCell];
      const canBeShaded = isIterable(value) ? value.has(shaded) : value === shaded;
      if (!canBeShaded) continue;
      // A cell which may still take either shade gets a half fill.
      const half = isIterable(value) && value.size > 1;
      for (const target of shadeCell === cell ? [cell] : [cell, shadeCell]) {
        this.getSvg().append(half
          ? this._makeHalfCellSquare(target) : this._makeCellSquare(target));
      }
    }
  }

  // The half of the cell right of a steep '/' through the center.
  _makeHalfCellSquare(cell) {
    const [x, y] = this.cellCenter(cell);
    const cellWidth = DisplayItem.CELL_SIZE;
    const skew = cellWidth / 5;
    const top = y - cellWidth / 2 + 1;
    const bottom = y + cellWidth / 2 + 1;
    const right = x + cellWidth / 2 + 1;
    const path = createSvgElement('path');
    path.setAttribute('d', [
      'M', x - skew, bottom,
      'L', right, bottom,
      'L', right, top,
      'L', x + skew, top,
      'Z',
    ].join(' '));
    return path;
  }
}

class CellHighlighter {
  constructor(display, cssClass) {
    this._cells = new Map();
    this._cssClass = cssClass;

    this._display = display;
    this._key = undefined;
  }

  key() {
    return this._key;
  }

  setCells(cellIds, key) {
    if (key && key === this._key) return;
    this.clear();
    for (const cellId of cellIds) this.addCell(cellId);
    this._key = key;
  }

  size() {
    return this._cells.size;
  }

  getCells() {
    return Array.from(this._cells.keys());
  }

  addCell(cell) {
    if (!this._cells.has(cell)) {
      const path = this._display.highlightCell(cell, this._cssClass);
      if (!path) return;
      this._cells.set(cell, path);
      return path;
    }
  }

  removeCell(cell) {
    const path = this._cells.get(cell);
    if (path) {
      this._display.removeHighlight(path);
      this._cells.delete(cell);
    }
  }

  clear() {
    for (const path of this._cells.values()) {
      this._display.removeHighlight(path)
    }
    this._cells.clear();
    this._key = undefined;
  }
}

// Like CellHighlighter, but draws a single border around the whole cell set
// (as bordered-region constraints are drawn) rather than per-cell.
class RegionHighlighter {
  constructor(display, cssClass, inset = 0) {
    this._display = display;
    this._cssClass = cssClass;
    this._inset = inset;
    this._cells = [];
    this._element = null;
  }

  setCells(cellIds) {
    this.clear();
    this._cells = [...cellIds];
    if (this._cells.length) {
      this._element = this._display.highlightRegion(
        this._cells, this._cssClass, this._inset);
    }
  }

  getCells() {
    return [...this._cells];
  }

  clear() {
    if (this._element) {
      this._display.removeHighlight(this._element);
      this._element = null;
    }
    this._cells = [];
  }
}

export class VarCellDisplay extends DisplayItem {
  constructor(svg, onRemove) {
    super(svg);
    this._onRemove = onRemove;
  }

  render(layout) {
    this.clear();
    if (!layout?.length) return;

    const labelHeight = CellPositioner.VAR_CELL_LABEL_HEIGHT;
    const svg = this.getSvg();

    for (const { group, columns, yLabel, y } of layout) {
      const count = group.cells.length;
      const block = renderCellBlock(count, columns);
      block.setAttribute('transform', `translate(0,${y})`);
      svg.append(block);

      // Close button.
      const close = createSvgElement('text');
      close.textContent = '\u00D7';
      setSvgAttrs(close, {
        'x': 0,
        'y': yLabel + labelHeight / 2 + 1,
        'class': 'var-cell-close',
      });
      close.addEventListener('click', () => this._onRemove(group.prefix));
      svg.append(close);

      // Draw label above the row.
      const label = createSvgElement('text');
      setSvgAttrs(label, {
        'x': 14,
        'y': yLabel + labelHeight - 3,
        'class': 'var-cell-label',
      });
      const groupPrefix = CellGeometry.displayCellId(group.prefix);
      const size = count % columns
        ? `${count}` : `${count / columns}x${columns}`;
      const groupLabel = group.label ? `: ${group.label}` : '';
      label.textContent = `${groupPrefix} [${size}]${groupLabel}`;
      svg.append(label);
    }
  }
}

export class CellPositioner {
  static VAR_CELL_GAP = 20;
  static VAR_CELL_LABEL_HEIGHT = 14;

  constructor() {
    this._geometry = null;
    this._centers = [];
    this._varCellLayout = { extraHeight: 0, extraWidth: 0, layout: [] };
  }

  reshape(geometry) {
    this._geometry = geometry;

    // Precompute grid cell centers.
    const cellSize = DisplayItem.CELL_SIZE;
    const numCols = geometry.numCols;
    const centers = new Array(geometry.numGridCells);
    for (let i = 0; i < geometry.numGridCells; i++) {
      const row = i / numCols | 0;
      const col = i % numCols | 0;
      centers[i] = [col * cellSize + cellSize / 2, row * cellSize + cellSize / 2];
    }
    this._centers = centers;
    this._varCellLayout = { extraHeight: 0, extraWidth: 0, layout: [] };
  }

  setVarCellGroups(groups) {
    const result = this._computeVarCellLayout(groups);
    this._varCellLayout = result;

    // Update centers with var cell positions.
    const cellSize = DisplayItem.CELL_SIZE;
    const centers = this._centers.slice(0, this._geometry.numGridCells);
    for (const { group, columns, y } of result.layout) {
      for (let i = 0; i < group.cells.length; i++) {
        const col = i % columns;
        const row = i / columns | 0;
        centers[group.cells[i]] = [
          col * cellSize + cellSize / 2,
          y + row * cellSize + cellSize / 2,
        ];
      }
    }
    this._centers = centers;

    return result;
  }

  varCellLayout() {
    return this._varCellLayout;
  }

  cellIndexAt(x, y) {
    const cellSize = DisplayItem.CELL_SIZE;
    const geometry = this._geometry;

    // Grid cells.
    const row = Math.floor(y / cellSize);
    const col = Math.floor(x / cellSize);
    if (row >= 0 && row < geometry.numRows && col >= 0 && col < geometry.numCols) {
      return geometry.cellIndex(row, col);
    }

    // Var cells.
    for (const { group, columns, rows, y: cellY } of this._varCellLayout.layout) {
      if (y >= cellY && y < cellY + rows * cellSize) {
        const r = Math.floor((y - cellY) / cellSize);
        const c = Math.floor(x / cellSize);
        const idx = r * columns + c;
        if (c >= 0 && c < columns && idx < group.cells.length) {
          return group.cells[idx];
        }
        return null;
      }
    }
    return null;
  }

  _computeVarCellLayout(groups) {
    if (!groups?.length) return { extraHeight: 0, extraWidth: 0, layout: [] };

    const cellSize = DisplayItem.CELL_SIZE;
    const gap = CellPositioner.VAR_CELL_GAP;
    const labelHeight = CellPositioner.VAR_CELL_LABEL_HEIGHT;
    const geometry = this._geometry;
    const gridHeight = cellSize * geometry.numRows;
    const gridWidth = cellSize * geometry.numCols;

    let yNext = gridHeight;
    let maxWidth = gridWidth;
    const layout = [];

    for (const group of groups) {
      if (group.hidden || !group.cells.length) continue;
      const columns = group.columns;
      const rows = Math.ceil(group.cells.length / columns);
      const yLabel = yNext + gap;
      const y = yLabel + labelHeight;
      layout.push({ group, columns, rows, yLabel, y });
      yNext = y + rows * cellSize;
      maxWidth = Math.max(maxWidth, columns * cellSize);
    }

    return {
      extraHeight: yNext - gridHeight,
      extraWidth: maxWidth - gridWidth,
      layout
    };
  }

  totalCells() {
    return this._geometry.totalCells();
  }

  cellCenter(cellIndex) {
    return this._centers[cellIndex]?.slice() || null;
  }

  cellIdCenter(cellId) {
    return this.cellCenter(this._geometry.parseCellId(cellId).cellIndex);
  }
}
