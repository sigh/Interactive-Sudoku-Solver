const {
  GridDisplay,
  BorderDisplay,
  DisplayItem,
  ColorPicker,
  CellValueRenderer,
  SolutionDisplay,
  svgPolyline,
  svgText,
  svgCircle,
  makeRegionBorder,
} = await import('./display.js' + self.VERSION_PARAM);
const { LineOptions, CellArgs, ShadedRegionOptions } = await import('../sudoku_constraint.js' + self.VERSION_PARAM);
const { createSvgElement, clearDOMNode } = await import('../util.js' + self.VERSION_PARAM);
const { SudokuConstraint, SudokuConstraintBase, OutsideConstraintBase } = await import('../sudoku_constraint.js' + self.VERSION_PARAM);
const { CellGeometry, CellGraph } = await import('../cell_geometry.js' + self.VERSION_PARAM);

const constraintDisplayOrder = () => [
  DefaultRegions,
  Windoku,
  Jigsaw,
  BorderedRegion,
  Indexing,
  Thermo,
  PillArrow,
  GenericLine,
  CustomLine,
  ShadedRegion,
  CountingCircles,
  Chaos,
  Diagonal,
  Dot,
  Letter,
  GreaterThan,
  Quad,
  Givens,
  OutsideClue,
];

class SvgPattern {
  static make(patternId, pattern, color) {
    switch (pattern) {
      case ShadedRegionOptions.SQUARE_PATTERN:
        return SvgPattern.makeSquare(patternId, color);
      case ShadedRegionOptions.DIAGONAL_PATTERN:
        return SvgPattern._makeDiagonal(patternId, color);
      case ShadedRegionOptions.CHECKERED_PATTERN:
        return SvgPattern._makeCheckered(patternId, color);
      case ShadedRegionOptions.HORIZONTAL_LINE_PATTERN:
        return SvgPattern._makeHorizontalLine(patternId, color);
      default:
        throw new Error(`Unknown pattern: ${pattern}`);
    }
  }

  static makeSquare(id, color) {
    const pattern = createSvgElement('pattern');
    pattern.id = id;
    const squareSize = DisplayItem.CELL_SIZE / 10;
    pattern.setAttribute('width', squareSize * 2);
    pattern.setAttribute('height', squareSize * 2);
    pattern.setAttribute('patternUnits', 'userSpaceOnUse');

    const rect = createSvgElement('rect');
    rect.setAttribute('width', squareSize);
    rect.setAttribute('height', squareSize);
    rect.setAttribute('x', squareSize / 2);
    rect.setAttribute('y', squareSize / 2);
    rect.setAttribute('fill', color);
    pattern.appendChild(rect);

    return pattern;
  }

  static _makeHorizontalLine(id, color) {
    const pattern = createSvgElement('pattern');
    pattern.id = id;
    const lineSpacing = DisplayItem.CELL_SIZE / 10;
    pattern.setAttribute('width', lineSpacing);
    pattern.setAttribute('height', lineSpacing);
    pattern.setAttribute('patternUnits', 'userSpaceOnUse');

    const line = createSvgElement('line');
    line.setAttribute('x1', '0');
    line.setAttribute('y1', '0');
    line.setAttribute('x2', lineSpacing);
    line.setAttribute('y2', '0');
    line.setAttribute('style', `stroke:${color}; stroke-width:${lineSpacing}`);
    pattern.appendChild(line);

    return pattern;
  }

  static _makeDiagonal(id, color) {
    const pattern = createSvgElement('pattern');
    pattern.id = id;
    const hatchWidth = '10';
    pattern.setAttribute('width', hatchWidth);
    pattern.setAttribute('height', hatchWidth);
    pattern.setAttribute('patternTransform', 'rotate(45 0 0)');
    pattern.setAttribute('patternUnits', 'userSpaceOnUse');

    const line = createSvgElement('line');
    line.setAttribute('x1', '0');
    line.setAttribute('y1', '0');
    line.setAttribute('x2', '0');
    line.setAttribute('y2', '10');
    line.setAttribute('style', `stroke:${color}; stroke-width:${hatchWidth}`);
    pattern.appendChild(line);

    return pattern;
  }

  static _makeCheckered(id, color) {
    const pattern = createSvgElement('pattern');
    pattern.id = id;
    const hatchWidth = DisplayItem.CELL_SIZE / 5;
    pattern.setAttribute('width', hatchWidth * 2);
    pattern.setAttribute('height', hatchWidth * 2);
    pattern.setAttribute('patternUnits', 'userSpaceOnUse');

    let rect = createSvgElement('rect');
    rect.setAttribute('width', hatchWidth);
    rect.setAttribute('height', hatchWidth);
    rect.setAttribute('x', 0);
    rect.setAttribute('y', 0);
    rect.setAttribute('fill', color);
    pattern.appendChild(rect);

    rect = createSvgElement('rect');
    rect.setAttribute('width', hatchWidth);
    rect.setAttribute('height', hatchWidth);
    rect.setAttribute('x', hatchWidth);
    rect.setAttribute('y', hatchWidth);
    rect.setAttribute('fill', color);
    pattern.appendChild(rect);

    return pattern;
  }
}

class ConstraintLine {
  static _DIAMOND_SIZE = 20;

  static make(points, options) {
    const len = points.length;
    if (len < 1) return createSvgElement('g');

    if (options.constructor !== LineOptions) {
      options = new LineOptions(options);
    }
    const circleRadius = options.circleRadius ?? BaseConstraintDisplayItem.CIRCLE_RADIUS;

    const g = createSvgElement('g');
    g.setAttribute('stroke', options.color);
    g.setAttribute('fill', options.color);
    g.setAttribute('stroke-width', options.width);
    g.setAttribute('stroke-linecap', 'round');

    // Default start and end markers to nodeMarker if not provided.
    let { startMarker, endMarker, nodeMarker } = options;
    if (nodeMarker) {
      startMarker ||= nodeMarker;
      endMarker ||= nodeMarker;
    }

    // Add the markers.
    if (startMarker) {
      const marker = ConstraintLine._makeMarker(startMarker, points[0], circleRadius);
      if (options.startMarkerDashed) marker.setAttribute('stroke-dasharray', '3 6');
      g.append(marker);
    }
    if (endMarker) {
      g.append(ConstraintLine._makeMarker(endMarker, points[len - 1], circleRadius));
    }
    if (nodeMarker) {
      for (let i = 1; i < len - 1; i++) {
        g.append(ConstraintLine._makeMarker(nodeMarker, points[i], circleRadius));
      }
    }
    if (options.midMarker) {
      // For even-length lines the middle is between the two central points.
      const [p0, p1] = [points[(len - 1) >> 1], points[len >> 1]];
      const circle = svgCircle(
        [(p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2], circleRadius / 2);
      circle.setAttribute('stroke-width', 0);
      g.append(circle);
    }

    // Trim endpoints back to empty end circles before drawing the path.
    const pathPoints = points.map(p => p.slice());
    if (len > 1) {
      if (startMarker === LineOptions.EMPTY_CIRCLE_MARKER) {
        ConstraintLine._removeCircleFromPath(pathPoints[0], points[1], circleRadius);
      }
      if (endMarker === LineOptions.EMPTY_CIRCLE_MARKER) {
        ConstraintLine._removeCircleFromPath(pathPoints[len - 1], points[len - 2], circleRadius);
      }
    }

    // Make and style the path.
    const path = svgPolyline(pathPoints);
    if (options.arrow) {
      path.setAttribute('marker-end', `url(#${options.arrowheadId ?? 'arrowhead'})`);
    }
    if (options.dashed) {
      const pattern = options.dashed === true ? '0.5 2' : options.dashed;
      const parts = pattern.split(' ').map(s => parseFloat(s) * options.width);
      path.setAttribute('stroke-dasharray', parts.join(' '));
    }
    g.append(path);

    return g;
  }

  static _makeMarker(marker, point, circleRadius) {
    switch (marker) {
      case LineOptions.EMPTY_CIRCLE_MARKER:
        {
          const circle = svgCircle(point, circleRadius);
          circle.setAttribute('fill', 'transparent');
          return circle;
        }
      case LineOptions.FULL_CIRCLE_MARKER:
        {
          const circle = svgCircle(point, circleRadius);
          circle.setAttribute('stroke-width', 0);
          return circle;
        }
      case LineOptions.SMALL_EMPTY_CIRCLE_MARKER:
        {
          const circle = svgCircle(point, LineOptions.THIN_LINE_WIDTH * 2);
          circle.setAttribute('fill', 'transparent');
          circle.setAttribute('stroke-width', 1);
          return circle;
        }
      case LineOptions.SMALL_FULL_CIRCLE_MARKER:
        {
          return svgCircle(point, LineOptions.THIN_LINE_WIDTH);
        }
      case LineOptions.DIAMOND_MARKER:
        {
          const diamond = ConstraintLine._makeDiamond(point);
          diamond.setAttribute('stroke-width', 0);
          return diamond;
        }
      default:
        throw new Error(`Unknown marker: ${marker}`);
    }
  }

  static _makeDiamond([x, y]) {
    const diamond = createSvgElement('path');
    const size = ConstraintLine._DIAMOND_SIZE;
    const parts = [
      'M', x, y - size,
      'L', x + size, y,
      'L', x, y + size,
      'L', x - size, y,
      'Z',
    ];
    diamond.setAttribute('d', parts.join(' '));
    return diamond;
  }

  static _removeCircleFromPath(p0, p1, circleRadius) {
    const [dx, dy] = [p1[0] - p0[0], p1[1] - p0[1]];
    const d = Math.sqrt(dx * dx + dy * dy);
    if (d === 0) return;
    const frac = circleRadius / d;
    p0[0] += dx * frac;
    p0[1] += dy * frac;
  }
}

class BaseConstraintDisplayItem extends DisplayItem {
  static IS_LAYOUT = false;
  static IS_DIMMABLE = false;
  static CIRCLE_RADIUS = 20;

  constructor(svg, cellPositioner) {
    super(svg, cellPositioner);

    svg.classList.add(
      this.constructor.IS_LAYOUT ? 'layout-constraint' : 'non-layout-constraint');

    if (this.constructor.IS_DIMMABLE) {
      svg.classList.add('dimmable-constraint');
    }
  }

  // drawItem should return an item that can be passed to removeItem to remove
  // the item from the display.
  // The returned item should be an svg element.
  drawItem(constraint, options) { throw new Error('Unimplemented'); }

  // By default, makeIcon returns a shaded grey region for the cells in the
  // constraint.
  makeIcon(constraint, options) {
    const cells = constraint.getCells(this._geometry);
    if (!cells.length) return null;
    const cellIds = cells.map(c => this._geometry.parseCellId(c).cellIndex);

    const g = createSvgElement('g');

    g.setAttribute('fill', 'lightgray');
    for (const cell of cellIds) {
      g.appendChild(this._makeCellSquare(cell));
    }

    return g;
  }

  removeItem(item) {
    item.parentNode?.removeChild(item);
  }
}

class Jigsaw extends BaseConstraintDisplayItem {
  static IS_LAYOUT = true;

  constructor(svg, cellPositioner) {
    super(svg, cellPositioner);

    this._regionGroup = createSvgElement('g');
    svg.append(this._regionGroup);

    this._regionElems = null;

    this._missingRegion = createSvgElement('g');
    this._missingRegion.setAttribute('fill', 'rgb(0, 0, 0)');
    this._missingRegion.setAttribute('opacity', '0.05');
    svg.append(this._missingRegion);

    this._colorPicker = new ColorPicker();

    this.clear();
  }

  clear() {
    this._colorPicker.clear();
    clearDOMNode(this._regionGroup);
    this._regionElems = new Map();
    this._updateMissingRegion();
  }

  removeItem(item) {
    if (this._regionElems.has(item)) {
      this._colorPicker.removeItem(item);
      item.parentNode?.removeChild(item);
      this._regionElems.delete(item);
      this._updateMissingRegion();
    }
  }

  drawItem(constraint, _) {
    const region = constraint.cells;
    const geometry = this._geometry;
    const cellSet = new Set(region.map(c => geometry.parseCellId(c).cellIndex));
    const graph = geometry.cellGraph();

    const g = makeRegionBorder(cellSet, geometry, this._cellPositioner, /* cornerCut= */ false);
    g.setAttribute('stroke-width', 2);
    g.setAttribute('stroke', 'rgb(100, 100, 100)');
    g.setAttribute('stroke-linecap', 'round');

    if (!graph.cellsAreConnected(cellSet)) {
      const color = this._colorPicker.pickColor();
      for (const cell of cellSet) {
        const path = this._makeCellSquare(cell);
        path.setAttribute('fill', color);
        path.setAttribute('opacity', 0.1);
        g.appendChild(path);
      }
      this._colorPicker.addItem(g, color);
    }

    this._regionGroup.appendChild(g);
    this._regionElems.set(g, region);
    this._updateMissingRegion();

    return g;
  }

  _updateMissingRegion() {
    // Clear missing region.
    const svg = this._missingRegion;
    clearDOMNode(svg);

    // Don't shade in anything if there are no jigsaw pieces.
    if (this._regionElems.size === 0) return;

    // Find the current missing cells.
    const missingCells = new Set();
    for (let i = 0; i < this._geometry.numGridCells; i++) missingCells.add(i);
    this._regionElems.forEach(
      cs => cs.forEach(c => missingCells.delete(this._geometry.parseCellId(c).cellIndex)));

    // Shade in the missing cells.
    for (const cell of missingCells) {
      svg.appendChild(this._makeCellSquare(cell));
    }
  }
}

class Indexing extends BaseConstraintDisplayItem {
  static IS_DIMMABLE = true;

  drawItem(constraint, _) {
    const cells = constraint.cells;
    const g = createSvgElement('g');

    const patternId = this._makePattern(g, constraint.indexType);
    const fill = `url(#${patternId})`

    for (const cellId of cells) {
      const path = this._makeCellSquare(
        this._geometry.parseCellId(cellId).cellIndex);
      path.setAttribute('fill', fill);
      path.setAttribute('opacity', '0.2');

      g.appendChild(path);
    }

    this._svg.append(g);
    return g;
  }

  _INDEXING_COL_COLOR = 'rgb(255, 150, 150)';
  _INDEXING_ROW_COLOR = 'rgb(50, 200, 50)';
  _nextPatternId = 0;

  _makePattern(g, indexType) {
    const patternId = 'indexing-' + this._nextPatternId++;
    g.appendChild(SvgPattern.makeSquare(
      patternId,
      indexType === SudokuConstraint.Indexing.ROW_INDEXING ?
        this._INDEXING_ROW_COLOR : this._INDEXING_COL_COLOR));
    return patternId;
  }
}

class GenericLine extends BaseConstraintDisplayItem {
  static IS_DIMMABLE = true;

  drawItem(constraint, options) {
    const item = this._makeItem(constraint, options);
    this._svg.append(item);

    return item;
  }

  makeIcon(constraint, options) {
    return this._makeItem(constraint, options);
  }

  _makeItem(constraint, options) {
    // TODO: Inline cellArgs.
    const cellArgs = new CellArgs(constraint.getCells(this._geometry), constraint.type);
    const cells = cellArgs.cells().slice();
    if (cellArgs.isLoop()) {
      cells.push(cells[0]);
    }

    return ConstraintLine.make(cells.map(c => this.cellIdCenter(c)), options);
  }
}

class Thermo extends GenericLine { }

export class Chaos extends BaseConstraintDisplayItem {
  static IS_DIMMABLE = true;
  static COLOR = 'rgb(140, 70, 220)';
  static SHORT_ARROW_LENGTH = DisplayItem.CELL_SIZE * 0.45;
  static CIRCLE_RADIUS = 16;

  drawItem(constraint, options) {
    const item = this._makeItem(constraint, options);
    this._svg.append(item);
    return item;
  }

  makeIcon(constraint, options) {
    return this._makeItem(constraint, options, false);
  }

  _makeItem(constraint, options, includeRegionCells = true) {
    const g = createSvgElement('g');
    const geometry = this._geometry;
    const regionCells = geometry.varCellsForGroup('CC');
    if (!regionCells) return g;

    const controlCellId = constraint.cells[0];
    const controlCellIndex = geometry.parseCellId(controlCellId).cellIndex;

    g.append(this._makeCircle(this.cellIdCenter(controlCellId)));

    if (includeRegionCells && controlCellIndex < geometry.numGridCells) {
      g.append(this._makeCircle(
        this.cellCenter(regionCells[controlCellIndex]), /* dashed= */ true));
    }

    if (options.multiArrow) this._appendArrows(g, constraint, regionCells, includeRegionCells);
    if (options.borderedRegion) this._appendBorderedRegion(g, constraint);

    return g;
  }

  _makeCircle(point, dashed = false) {
    const circle = svgCircle(point, this.constructor.CIRCLE_RADIUS);
    circle.setAttribute('fill', 'transparent');
    circle.setAttribute('stroke', this.constructor.COLOR);
    circle.setAttribute('stroke-width', String(LineOptions.THIN_LINE_WIDTH));
    if (dashed) circle.setAttribute('stroke-dasharray', '3 6');
    return circle;
  }

  _appendArrows(g, constraint, regionCells, includeRegionCells) {
    const geometry = this._geometry;
    const controlCell = constraint.cells[0];
    const regionCellOffset = regionCells[0];
    const arms = constraint.expandedArms(geometry);

    for (const arm of arms) {
      const group = [controlCell];
      for (const cellId of arm) {
        group.push(geometry.makeCellIdFromIndex(geometry.parseCellId(cellId).cellIndex - regionCellOffset));
      }
      const item = this._makeArrowLine(group, regionCellOffset);
      if (item) g.append(item);
    }

    const controlCellIndex = geometry.parseCellId(controlCell).cellIndex;
    if (includeRegionCells
      && controlCellIndex < geometry.numGridCells
      && regionCells.length === geometry.numGridCells) {
      const controlRegionCell = geometry.makeCellIdFromIndex(regionCells[controlCellIndex]);
      for (const arm of arms) {
        const item = this._makeArrowLine([controlRegionCell, ...arm], regionCellOffset, true);
        if (item) g.append(item);
      }
    }
  }

  _makeArrowLine(cells, regionCellOffset, startMarkerDashed = false) {
    const points = [];
    let lastCellIndex = null;
    for (const cellId of cells) {
      const cellIndex = this._geometry.parseCellId(cellId).cellIndex;
      const point = this.cellCenter(cellIndex);
      if (points.length === 1 && point[0] === points[0][0] && point[1] === points[0][1]) continue;

      points.push(point);
      lastCellIndex = cellIndex < this._geometry.numGridCells ? cellIndex : cellIndex - regionCellOffset;
    }
    if (points.length < 2) return null;

    const lineOptions = {
      color: this.constructor.COLOR,
      arrow: true,
      arrowheadId: 'chaos-arrowhead',
      startMarker: LineOptions.EMPTY_CIRCLE_MARKER,
      startMarkerDashed,
      width: LineOptions.THIN_LINE_WIDTH,
      circleRadius: this.constructor.CIRCLE_RADIUS,
    };
    const direction = this._straightArmDirection(points);
    if (!direction || !this._reachesGridEdge(lastCellIndex, direction)) {
      return ConstraintLine.make(points, { ...lineOptions, dashed: true });
    }

    const start = points[0];
    const end = [
      start[0] + direction[0] * this.constructor.SHORT_ARROW_LENGTH,
      start[1] + direction[1] * this.constructor.SHORT_ARROW_LENGTH,
    ];
    return ConstraintLine.make([start, end], lineOptions);
  }

  _appendBorderedRegion(g, constraint) {
    if (constraint.cells.length < 2) return;
    const geometry = this._geometry;
    const color = this.constructor.COLOR;
    const cellSet = new Set(constraint.cells.slice(1).map(c => geometry.parseCellId(c).cellIndex));
    const border = makeRegionBorder(cellSet, geometry, this._cellPositioner, /* cornerCut= */ true, /* inset= */ 3);
    border.setAttribute('stroke', color);
    border.setAttribute('stroke-width', '5');
    border.setAttribute('fill', 'none');
    border.setAttribute('opacity', '0.4');
    border.setAttribute('stroke-linejoin', 'round');
    g.append(border);
  }

  _reachesGridEdge(cell, direction) {
    return this._geometry.cellGraph().traverse(
      cell, direction[1], direction[0]) === null;
  }

  _straightArmDirection(points) {
    const start = points[0];
    let direction = null;

    for (const point of points.slice(1)) {
      const deltaX = point[0] - start[0];
      const deltaY = point[1] - start[1];
      if (!deltaX && !deltaY) continue;
      if (!this._isStraightDirection(deltaX, deltaY)) return null;

      const armDirection = [Math.sign(deltaX), Math.sign(deltaY)];
      if (!direction) {
        direction = armDirection;
      } else if (direction[0] !== armDirection[0] || direction[1] !== armDirection[1]) {
        return null;
      }
    }

    return direction;
  }

  _isStraightDirection(deltaX, deltaY) {
    if (deltaX === 0) return true;
    if (deltaY === 0) return true;
    return Math.abs(deltaX) === Math.abs(deltaY);
  }
}

export class CustomLine extends GenericLine {
  constructor(svg, cellPositioner) {
    super(svg, cellPositioner);
    this._colorPicker = new ColorPicker();
  }

  clear() {
    super.clear();
    this._colorPicker.clear();
  }

  removeItem(item) {
    this._colorPicker.removeItem(item);
    super.removeItem(item);
  }

  makeIcon(constraint, options) {
    return this._makeItem(constraint, options, true);
  }

  drawItem(constraint, options) {
    const item = this._makeItem(constraint, options, false);
    this._svg.append(item);
    return item;
  }

  _makeItem(constraint, options, isIcon) {
    const groups = options.splitFn
      ? options.splitFn(constraint)
      : [constraint.cells];

    const colorKey = `${constraint.displayKey()}-${constraint.type}`;
    // Note: We want the colors to be consistent, even for makeIcon.
    const color = this._colorPicker.pickForKey(colorKey);
    const lineOptions = {
      color,
      width: LineOptions.THIN_LINE_WIDTH,
      nodeMarker: options.nodeMarker,
      startMarker: LineOptions.SMALL_FULL_CIRCLE_MARKER,
      dashed: options.dashed ?? true,
    };

    let elem;
    if (groups.length === 1) {
      elem = ConstraintLine.make(groups[0].map(c => this.cellIdCenter(c)), lineOptions);
    } else {
      elem = createSvgElement('g');
      for (const group of groups) {
        elem.append(ConstraintLine.make(group.map(c => this.cellIdCenter(c)), lineOptions));
      }
    }

    // Icons are never passed to removeItem, so register them under the
    // colorKey itself rather than the element. This keeps the color reserved
    // without accumulating an entry per icon.
    this._colorPicker.addItem(isIcon ? colorKey : elem, color, [colorKey]);

    return elem;
  }
}

class PillArrow extends GenericLine {
  _nextMaskId = 0;

  drawItem(constraint, _) {
    const item = this._makeItem(constraint, false);
    this._svg.append(item);
    return item;
  }

  makeIcon(constraint, _) {
    return this._makeItem(constraint, true);
  }

  _makeItem(constraint, isIcon) {
    const cells = constraint.cells;
    const pillSize = constraint.pillSize;

    const pillWidth = this.constructor.CIRCLE_RADIUS * 2;

    // Create with default line options.
    const options = new LineOptions();
    const g = createSvgElement('g');
    g.setAttribute('stroke', options.color);
    g.setAttribute('fill', options.color);
    g.setAttribute('stroke-width', options.width);
    g.setAttribute('stroke-linecap', 'round');

    const points = cells.map(c => this.cellIdCenter(c));
    const pillPoints = points.slice(0, pillSize);

    // Make the mask for the inside of the pill.
    const maskId = !isIcon ? 'pill-mask-' + this._nextMaskId++ : null;
    if (maskId) {
      const mask = createSvgElement('mask');
      mask.setAttribute('id', maskId);
      mask.setAttribute('maskUnits', 'userSpaceOnUse');

      const rect = createSvgElement('rect');
      rect.setAttribute('fill', 'white');
      rect.setAttribute('stroke-width', 0);
      rect.setAttribute('width', '100%');
      rect.setAttribute('height', '100%');
      mask.append(rect);

      const pillInside = svgPolyline(pillPoints);
      pillInside.setAttribute('stroke-width', pillWidth - 2 * options.width);
      pillInside.setAttribute('stroke', 'black');
      mask.append(pillInside);
      g.append(mask);
    }

    // Draw the pill.
    {
      const pill = svgPolyline(pillPoints);
      pill.setAttribute('stroke-width', pillWidth);
      if (maskId) {
        pill.setAttribute('mask', `url(#${maskId})`);
      }
      g.append(pill);
    }

    // Draw the arrow.
    {
      const arrow = svgPolyline(points.slice(pillSize - 1));
      arrow.setAttribute('marker-end', 'url(#arrowhead)');
      if (maskId) {
        arrow.setAttribute('mask', `url(#${maskId})`);
      }
      g.append(arrow);
    }

    return g;
  }
}

class Dot extends BaseConstraintDisplayItem {
  static IS_DIMMABLE = true;

  drawItem(constraint, options) {
    const g = createSvgElement('g');
    g.setAttribute('fill', options.color);
    g.setAttribute('stroke', 'black');
    g.setAttribute('stroke-width', 1);

    for (const [a, b] of constraint.adjacentPairs(this._geometry)) {
      // Find the midpoint between the squares.
      let [x0, y0] = this.cellCenter(a);
      let [x1, y1] = this.cellCenter(b);
      let x = (x0 + x1) / 2;
      let y = (y0 + y1) / 2;

      let dot = createSvgElement('circle');
      dot.setAttribute('cx', x);
      dot.setAttribute('cy', y);
      dot.setAttribute('r', 4);
      g.append(dot);
    }

    this._svg.append(g);

    return g;
  }
}
class Letter extends BaseConstraintDisplayItem {
  static IS_DIMMABLE = true;

  drawItem(constraint, _) {
    const letter = constraint.type.toLowerCase();

    const g = createSvgElement('g');

    for (const [a, b] of constraint.adjacentPairs(this._geometry)) {

      // Find the midpoint between the squares.
      let [x0, y0] = this.cellCenter(a);
      let [x1, y1] = this.cellCenter(b);
      let x = (x0 + x1) / 2;
      let y = (y0 + y1) / 2;

      // Create a white background using a larger font weight.
      let text = svgText(letter, x, y, 'xv-display');
      text.setAttribute('text-anchor', 'middle');
      text.setAttribute('dominant-baseline', 'middle');
      text.setAttribute('style', 'font-size: 20; font-weight: 900;');
      text.setAttribute('fill', 'white');
      g.append(text);

      // Create the actual text.
      text = svgText(letter, x, y, 'xv-display');
      text.setAttribute('text-anchor', 'middle');
      text.setAttribute('dominant-baseline', 'middle');
      text.setAttribute('style', 'font-size: 20; font-weight: 100;');
      g.append(text);
    }

    this._svg.append(g);

    return g;
  }
}

class ShadedRegion extends BaseConstraintDisplayItem {
  static IS_DIMMABLE = true;

  constructor(svg, cellPositioner) {
    super(svg, cellPositioner);
    this._unusedPatternId = 0;
    this._colorPicker = new ColorPicker();

    this.clear();
  }

  clear() {
    super.clear();
    this._colorPicker.clear();
  }

  removeItem(item) {
    this._colorPicker.removeItem(item);
    super.removeItem(item);
  }

  drawItem(constraint, options) {
    const item = this._makeItem(constraint, options, null);
    this._svg.append(item);
    return item;
  }

  makeIcon(constraint, options) {
    return this._makeItem(constraint, options, 'blue');
  }

  _makeItem(constraint, options, colorOverride) {
    const cells = constraint.cells;
    const label = constraint[options?.labelField];

    const region = this._makeRegion(
      cells, label, options?.pattern, colorOverride);

    if (options?.lineConfig) {
      const line = ConstraintLine.make(cells.map(c => this.cellIdCenter(c)), options.lineConfig);
      region.append(line);
    }

    return region;
  }

  _makeRegion(cells, label, pattern, colorOverride) {
    const region = createSvgElement('g');

    const cellIndexes = cells
      .map(c => this._geometry.parseCellId(c).cellIndex)
      .filter(c => this.cellCenter(c));
    if (!cellIndexes.length) return region;

    const color = colorOverride || this._chooseCellColor(cellIndexes);

    let patternId = null;
    if (pattern) {
      patternId = 'shaded-region-' + this._unusedPatternId++;
      region.appendChild(SvgPattern.make(patternId, pattern, color));
    }

    for (const cell of cellIndexes) {
      const path = this._makeCellSquare(cell);
      if (pattern) {
        path.setAttribute('fill', `url(#${patternId})`);
      } else {
        path.setAttribute('fill', color);
      }
      path.setAttribute('opacity', '0.1');

      region.appendChild(path);
    }

    if (!colorOverride) {
      this._colorPicker.addItem(region, color, cellIndexes);
    }

    // Draw the sum in the top-left most cell, i.e. the smallest index.
    if (label !== undefined) {
      const topLeftCell = cellIndexes.reduce((a, b) => a < b ? a : b);
      const [cx, cy] = this.cellCenter(topLeftCell);
      const half = DisplayItem.CELL_SIZE / 2;
      const text = svgText(label, cx - half, cy - half + 2, 'shaded-region-label');
      region.append(text);
      text.setAttribute('filter', 'url(#text-bg-filter)');
    }

    return region;
  }

  _chooseCellColor(cellIds) {
    const geometry = this._geometry;
    // Use a greedy algorithm to choose the graph color.
    const adjacentCells = [];
    const graph = geometry.cellGraph();
    for (const cell of cellIds) {
      const edges = graph.cellEdges(cell);
      if (!edges) continue;
      for (const adjCell of edges) {
        if (adjCell !== null) adjacentCells.push(adjCell);
      }
    }
    return this._colorPicker.pickAvoiding(adjacentCells);
  }
}

class CountingCircles extends BaseConstraintDisplayItem {
  static IS_DIMMABLE = true;

  constructor(svg, cellPositioner) {
    super(svg, cellPositioner);
    this._colorPicker = new ColorPicker();
  }

  clear() {
    super.clear();
    this._colorPicker.clear();
  }

  removeItem(item) {
    this._colorPicker.removeItem(item);
    super.removeItem(item);
  }

  drawItem(constraint, _) {
    const item = this._makeItem(constraint, null);
    this._svg.append(item);
    return item;
  }

  makeIcon(constraint, _) {
    return this._makeItem(constraint, 'blue');
  }

  _makeItem(constraint, colorOverride) {
    const cells = constraint.cells;
    const region = createSvgElement('g');
    const color = colorOverride || this._colorPicker.pickColor();

    for (const cellId of cells) {
      const point = this.cellIdCenter(cellId);
      const circle = svgCircle(point, this.constructor.CIRCLE_RADIUS);
      circle.setAttribute('stroke', color);
      circle.setAttribute('fill', 'transparent');
      circle.setAttribute('stroke-width', 2);
      circle.setAttribute('opacity', '0.3');

      region.appendChild(circle);
    }

    if (!colorOverride) {
      this._colorPicker.addItem(region, color);
    }

    return region;
  }
}

class Quad extends BaseConstraintDisplayItem {
  static IS_DIMMABLE = true;

  drawItem(constraint) {
    const topLeftCell = constraint.topLeftCell;
    const values = constraint.values;

    const quad = createSvgElement('g');
    const QUAD_CIRCLE_RADIUS = 10;
    const QUAD_TEXT_OFFSET = 5;

    const [x, y] = this.cellIdCenter(topLeftCell);
    const half = DisplayItem.CELL_SIZE / 2;
    const [cx, cy] = [x + half, y + half];
    const circle = createSvgElement('circle');
    circle.setAttribute('cx', cx);
    circle.setAttribute('cy', cy);
    circle.setAttribute('r', QUAD_CIRCLE_RADIUS);
    circle.setAttribute('fill', 'white');
    circle.setAttribute('stroke', 'black');
    circle.setAttribute('stroke-width', 1);
    quad.appendChild(circle);

    // Space out values evenly around the circle.
    const numValues = values.length;
    const angleInc = 2 * Math.PI / numValues;
    const startAngle = numValues > 2 ? - Math.PI / 2 : Math.PI;
    const offset = numValues === 1 ? 0 : QUAD_TEXT_OFFSET;
    for (let i = 0; i < numValues; i++) {
      const value = values[i];
      const x = cx + Math.cos(startAngle + i * angleInc) * offset;
      const y = 1 + cy + Math.sin(startAngle + i * angleInc) * offset;
      const text = svgText(value, x, y, 'quad-value');
      quad.appendChild(text);
    }

    this._svg.append(quad);

    return quad;
  }
}

class Diagonal extends BaseConstraintDisplayItem {
  static IS_LAYOUT = true;

  constructor(svg, cellPositioner) {
    super(svg, cellPositioner);

    svg.setAttribute('stroke-width', 1);
    svg.setAttribute('stroke', 'rgb(255, 0, 0)');
  }

  drawItem(constraint, _) {
    const direction = constraint.direction;
    const geometry = this._geometry;

    const gridWidth = DisplayItem.CELL_SIZE * geometry.numCols;
    const gridHeight = DisplayItem.CELL_SIZE * geometry.numRows;
    const line = svgPolyline([
      [0, direction > 0 ? gridHeight : 0],
      [gridWidth, direction > 0 ? 0 : gridHeight],
    ]);

    this.getSvg().appendChild(line);

    return line;
  }
}

class Windoku extends BaseConstraintDisplayItem {
  static IS_LAYOUT = true;

  constructor(svg, cellPositioner) {
    super(svg, cellPositioner);

    svg.setAttribute('fill', 'rgb(255, 0, 255)');
    svg.setAttribute('opacity', '0.1');

    this.clear();
  }

  clear() {
    this.removeItem(null);
  }

  reshape(geometry) {
    super.reshape(geometry);
    super.clear();

    const svg = this.getSvg();

    for (const region of SudokuConstraint.Windoku.regions(geometry)) {
      for (const cell of region) {
        svg.append(this._makeCellSquare(cell));
      }
    }
  }

  drawItem(constraint, _) {
    this.getSvg().removeAttribute('display');
    return this.getSvg();
  }

  removeItem(item) {
    this.getSvg().setAttribute('display', 'none');
  }
}

class DefaultRegions extends BaseConstraintDisplayItem {
  static IS_LAYOUT = true;

  constructor(svg, cellPositioner) {
    super(svg, cellPositioner);

    svg.setAttribute('stroke-width', 2);
    svg.setAttribute('stroke', 'rgb(0, 0, 0)');
    svg.setAttribute('stroke-linecap', 'round');

    this.clear();
  }

  clear() {
    this._noBoxes = false;
    this._regionSize = null;
    this.removeItem(null);
  }

  reshape(geometry) {
    super.reshape(geometry);
    this._draw();
  }

  _draw() {
    super.clear();
    const geometry = this._geometry;
    if (!geometry) return;

    const svg = this.getSvg();

    if (this._noBoxes || geometry.gridType !== CellGeometry.SUDOKU_GRID_TYPE) {
      svg.setAttribute('display', 'none');
      return;
    }

    // Determine effective box dimensions.
    const effectiveSize = this._regionSize
      ?? CellGeometry.defaultNumValues(geometry.numRows, geometry.numCols);
    const [boxHeight, boxWidth] = CellGeometry.boxDimsForSize(
      geometry.numRows, geometry.numCols, effectiveSize);

    if (!boxHeight || !boxWidth) {
      svg.setAttribute('display', 'none');
      return;
    }

    const cellSize = DisplayItem.CELL_SIZE;
    const gridWidthPixels = cellSize * geometry.numCols;
    const gridHeightPixels = cellSize * geometry.numRows;

    for (let i = boxWidth; i < geometry.numCols; i += boxWidth) {
      svg.appendChild(svgPolyline([
        [i * cellSize, 0],
        [i * cellSize, gridHeightPixels],
      ]));
    }
    for (let i = boxHeight; i < geometry.numRows; i += boxHeight) {
      svg.appendChild(svgPolyline([
        [0, i * cellSize],
        [gridWidthPixels, i * cellSize],
      ]));
    }

    svg.removeAttribute('display');
  }

  drawItem(constraint, _) {
    if (constraint.type === 'NoBoxes') {
      this._noBoxes = true;
    } else if (constraint.type === 'RegionSize') {
      this._regionSize = constraint.size;
    }
    this._draw();
    return constraint;
  }

  removeItem(constraint) {
    if (constraint?.type === 'NoBoxes') {
      this._noBoxes = false;
    } else if (constraint?.type === 'RegionSize') {
      this._regionSize = null;
    }
    this._draw();
  }
}

class BorderedRegion extends BaseConstraintDisplayItem {
  static IS_DIMMABLE = true;

  constructor(svg, cellPositioner) {
    super(svg, cellPositioner);
    this._colorPicker = new ColorPicker();
    this._unusedPatternId = 0;
  }

  clear() {
    super.clear();
    this._colorPicker.clear();
  }

  removeItem(item) {
    this._colorPicker.removeItem(item);
    super.removeItem(item);
  }

  drawItem(constraint, options) {
    const item = this._makeItem(constraint, options, null);
    this._svg.append(item);
    return item;
  }

  makeIcon(constraint, options) {
    return this._makeItem(constraint, options, 'gray');
  }

  _makeItem(constraint, options, colorOverride) {
    const geometry = this._geometry;
    const color = colorOverride || this._colorPicker.pickColor();

    let groups = null;
    if (options.splitFn) {
      groups = options.splitFn(constraint);
    } else {
      groups = [constraint.getCells(geometry)];
    }

    const g = createSvgElement('g');

    let patternId = null;
    if (options.pattern) {
      patternId = 'bordered-region-' + this._unusedPatternId++;
      g.appendChild(SvgPattern.make(patternId, options.pattern, color));
    }
    const fill = patternId ? `url(#${patternId})` : color;

    // The whole group is rendered at groupOpacity, so divide it out of the cell
    // opacity to make fillOpacity the effective (composited) fill opacity.
    const groupOpacity = options.opacity ?? 0.4;
    const fillOpacity = options.fillOpacity;
    const cellOpacity = fillOpacity === undefined
      ? undefined : Math.min(1, fillOpacity / groupOpacity);
    for (const group of groups) {
      const cellSet = new Set(group.map(c => geometry.parseCellId(c).cellIndex));

      if (cellOpacity !== undefined) {
        for (const cell of cellSet) {
          const path = this._makeCellSquare(cell);
          path.setAttribute('fill', fill);
          path.setAttribute('opacity', String(cellOpacity));
          g.append(path);
        }
      }

      const border = makeRegionBorder(
        cellSet,
        geometry,
        this._cellPositioner,
        /* cornerCut= */ true,
        options.inset);
      g.append(border);
    }

    if (options.markFirstCell) {
      const firstCell = groups[0][0];
      const circle = svgCircle(this.cellIdCenter(firstCell), this.constructor.CIRCLE_RADIUS);
      circle.setAttribute('fill', 'transparent');
      g.append(circle);
    }

    const strokeWidth = options.strokeWidth ?? (
      options.inset ? options.inset * 2 : 5);
    g.setAttribute('stroke-width', strokeWidth);
    g.setAttribute('stroke', color);
    if (options.dashed) g.setAttribute('stroke-dasharray', '8 2');
    g.setAttribute('opacity', groupOpacity);
    g.setAttribute('stroke-linejoin', 'round');

    if (!colorOverride) {
      this._colorPicker.addItem(g, color);
    }

    return g;
  }
}

class OutsideClue extends BaseConstraintDisplayItem {
  constructor(svg, cellPositioner, inputManager) {
    super(svg, cellPositioner);
    inputManager.addSelectionPreserver(svg);

    this._inputManager = inputManager;
    this._selectedArrow = null;
    inputManager.onSelection(() => this._clearSelectedArrow());

    this._handleClick = (arrowId, cells) => {
      inputManager.setSelection(cells);
      inputManager.updateOutsideArrowSelection(arrowId);

      const arrow = this._outsideArrowMap.get(arrowId);
      this._selectedArrow = arrow.svg;
      this._selectedArrow.classList.add('selected-arrow');
    };

    this._outsideArrowMap = new Map();
  }

  _clearSelectedArrow() {
    if (this._selectedArrow) {
      this._selectedArrow.classList.remove('selected-arrow');
      this._selectedArrow = null;
    }
    this._inputManager.updateOutsideArrowSelection(null);
  }

  clear() {
    for (const arrowId of this._outsideArrowMap.keys()) {
      const textNode = this._getArrowTextElement(arrowId);
      clearDOMNode(textNode);
      this._updateValueLayout(textNode);
    }
  }

  reshape(geometry) {
    super.reshape(geometry);
    if (this._selectedArrow) this._clearSelectedArrow();
    super.clear();
    this._outsideArrowMap.clear();

    // No arrows on shapes where outside clues are invalid.
    if (!OutsideConstraintBase.isValidForShape(geometry)) return;

    const diagonalCellMap = SudokuConstraint.LittleKiller.cellMap(geometry);
    for (const arrowId in diagonalCellMap) {
      this._addArrowSvg(
        'diagonal-arrow', arrowId, diagonalCellMap[arrowId]);
    }
    for (const [arrowId, cells] of SudokuConstraintBase.fullLineCellMap(geometry)) {
      if (cells.length > 1) {
        this._addArrowSvg('full-line-arrow', arrowId, cells);
      }
    }
  }

  drawItem(constraint, displayConfig) {
    const { arrowId, value } = constraint;

    const textNode = this._getArrowTextElement(arrowId);
    if (!textNode) return null;  // Invalid arrowId.

    const valueString = displayConfig.clueTemplate.replace('$CLUE', value);
    const tspan = createSvgElement('tspan');
    tspan.appendChild(document.createTextNode(valueString));
    textNode.appendChild(tspan);

    this._updateValueLayout(textNode);

    return tspan;
  }

  removeItem(item) {
    const textNode = item.parentNode;
    if (textNode) {
      textNode.removeChild(item);
      this._updateValueLayout(textNode);
    }
  }

  _getArrowTextElement(arrowId) {
    return this._outsideArrowMap.get(arrowId)?.text;
  }

  _updateValueLayout(textNode) {
    const tspans = textNode.childNodes;

    {
      const elem = textNode.parentNode;
      // If there are no values, set it inactive and stop.
      if (!tspans.length) {
        elem.classList.remove('active-arrow');
        textNode.removeAttribute('style');
        return;
      }

      elem.classList.add('active-arrow');
    }

    if (textNode.classList.contains('vertical-text')) {
      // For rows, we need to show the values vertically.
      // Adjust the tspan positions.

      // Set the x position to the default for the text element.
      // This is as if we were positioning a single value.
      const x = textNode.getAttribute('x');
      // The spacing between each value (in line-height units).
      const spacingEm = 1.2;
      // The initial y value needs to be adjusted for the fact we have
      // multiple lines. We are adjusting from a baseline of a single line.
      const initialDyEm = -spacingEm * (tspans.length - 1) / 2;
      for (let i = 0; i < tspans.length; i++) {
        const tspan = tspans[i];
        tspan.setAttribute('x', x);
        tspan.setAttribute('dy', (i === 0 ? initialDyEm : spacingEm) + 'em');
      }
    }

    // Choose font size based on the number of values, with a floor so that
    // many stacked values stay positive.
    const fontSize = Math.max(5, 17 - 2 * tspans.length);
    textNode.setAttribute('style', `font-size: ${fontSize}px`);
  }

  _addArrowSvg(arrowType, arrowId, cells) {
    const geometry = this._geometry;

    const parsedCells = cells.map(c => geometry.parseCellId(c));

    const cell0 = parsedCells[0];
    const cell1 = parsedCells[1];

    const { arrowSvg, text } = this._makeArrow(
      cell0.row, cell0.col,
      cell1.row - cell0.row,
      cell1.col - cell0.col);
    this.getSvg().appendChild(arrowSvg);

    this._outsideArrowMap.set(arrowId, { svg: arrowSvg, text });
    arrowSvg.onclick = () => this._handleClick(arrowId, cells);
    arrowSvg.classList.add(arrowType);
  };

  _makeArrow(row, col, dr, dc) {
    const geometry = this._geometry;

    const [x, y] = this.cellIdCenter(geometry.makeCellId(row, col));
    const cellSize = DisplayItem.CELL_SIZE;

    const arrowLen = 0.2;
    const arrowX = x - dc * cellSize * (0.5 + arrowLen);
    const arrowY = y - dr * cellSize * (0.5 + arrowLen);
    const d = cellSize * arrowLen - 1;
    const dx = dc * d;
    const dy = dr * d;

    let directions = [
      'M', arrowX, arrowY,
      'L', arrowX + dx, arrowY + dy,
    ];
    let path = createSvgElement('path');
    path.setAttribute('d', directions.join(' '));

    path.setAttribute('marker-end', 'url(#arrowhead)');
    path.setAttribute('fill', 'transparent');
    path.setAttribute('stroke', 'rgb(200, 200, 200)');
    path.setAttribute('stroke-width', 3);
    path.setAttribute('stroke-linecap', 'round');

    let hitboxSize = d + 8;
    let hitbox = createSvgElement('rect');
    hitbox.setAttribute('x', arrowX + dx / 2 - hitboxSize / 2);
    hitbox.setAttribute('y', arrowY + dy / 2 - hitboxSize / 2);
    hitbox.setAttribute('height', hitboxSize);
    hitbox.setAttribute('width', hitboxSize);
    hitbox.setAttribute('fill', 'transparent');

    let text = createSvgElement('text');
    let textOffsetFactor = dx * dy ? 0.6 : 0.4;
    text.setAttribute('x', arrowX - dx * textOffsetFactor);
    text.setAttribute('y', arrowY - dy * textOffsetFactor);
    text.setAttribute('text-anchor', 'middle');
    text.setAttribute('dominant-baseline', 'middle');
    if (dr === 0) text.classList.add('vertical-text');

    let arrow = createSvgElement('g');
    arrow.appendChild(hitbox);
    arrow.appendChild(path);
    arrow.appendChild(text);
    arrow.classList.add('outside-arrow');

    return { arrowSvg: arrow, text };
  };
}

class Givens extends BaseConstraintDisplayItem {
  constructor(svg, cellPositioner) {
    super(svg, cellPositioner);

    const REPLACE_CHAR = '●';
    this._valueRenderer = new CellValueRenderer(
      v => REPLACE_CHAR + (v < 10 ? '' : ' '));

    this._maskMap = new Map();
    this._mask = this._makeMask();
  }

  getMask() { return this._mask; }

  _makeMask() {
    const mask = createSvgElement('mask');
    mask.id = SolutionDisplay.GIVENS_MASK_ID;
    mask.setAttribute('maskUnits', 'userSpaceOnUse');
    mask.setAttribute('class', 'non-layout-constraint');
    mask.append(this._makeMaskRect());
    return mask;
  }

  _makeMaskRect() {
    const rect = createSvgElement('rect');
    rect.setAttribute('width', '100%');
    rect.setAttribute('height', '100%');
    rect.setAttribute('fill', 'white');
    return rect;
  }

  reshape(geometry) {
    super.reshape(geometry);
    this._valueRenderer.reshape(geometry);
  }

  drawItem(constraint) {
    const values = constraint.values;
    const cellIndex = this._geometry.parseCellId(constraint.cell).cellIndex;
    const item = this._valueRenderer.makeValue(
      cellIndex, this.cellCenter(cellIndex),
      values.length === 1 ? values[0] : values);
    this._svg.append(item);

    if (values.length === 1) {
      const square = this._makeCellSquare(cellIndex);
      square.setAttribute('fill', 'black');
      this._mask.append(square);
      this._maskMap.set(item, square);
    }

    return item;
  }

  removeItem(item) {
    super.removeItem(item);

    const maskItem = this._maskMap.get(item);
    if (maskItem) {
      maskItem.parentNode?.removeChild(maskItem);
      this._maskMap.delete(item);
    }
  }

  clear() {
    super.clear();
    clearDOMNode(this._mask);
    this._mask.append(this._makeMaskRect());
    this._maskMap.clear();
  }
}

class GreaterThan extends BaseConstraintDisplayItem {
  static IS_DIMMABLE = true;

  drawItem(constraint, options) {
    const result = createSvgElement("g");
    result.setAttribute('fill', 'transparent');
    result.setAttribute('stroke', 'black');
    result.setAttribute('stroke-width', 1.5);
    result.setAttribute('stroke-linecap', 'round');

    for (const [cell0, cell1] of constraint.adjacentPairs(this._geometry)) {
      result.appendChild(this._drawGreaterThanDecoration(cell0, cell1));
    }

    this._svg.append(result);
    return result;
  }

  _drawGreaterThanDecoration(cell0, cell1) {
    // Find the midpoint between the squares.
    const [x0, y0] = this.cellCenter(cell0);
    const [x1, y1] = this.cellCenter(cell1);
    const x = (x0 + x1) / 2;
    const y = (y0 + y1) / 2;
    const cellSize = DisplayItem.CELL_SIZE;
    const COMPARISON_SIZE = 0.1 * cellSize;
    const SQUASH = 0.4;
    const dC = Math.sign(x1 - x0);
    const dR = Math.sign(y1 - y0);
    if (dC === 0) {
      // Vertical comparison
      if (dR === 0) throw new Error("Can't have self comparison");
      return svgPolyline([
        [x - COMPARISON_SIZE, y - dR * COMPARISON_SIZE * SQUASH],
        [x, y + dR * COMPARISON_SIZE * SQUASH],
        [x + COMPARISON_SIZE, y - dR * COMPARISON_SIZE * SQUASH]
      ]);
    } else if (dR === 0) {
      // Horizontal comparison
      return svgPolyline([
        [x - dC * COMPARISON_SIZE * SQUASH, y - COMPARISON_SIZE],
        [x + dC * COMPARISON_SIZE * SQUASH, y],
        [x - dC * COMPARISON_SIZE * SQUASH, y + COMPARISON_SIZE]
      ]);
    }
    throw new Error("Invalid comparison direction");
  }
}

export class ConstraintDisplay {
  constructor(inputManager, displayContainer) {
    this._geometry = null;

    displayContainer.addElement(this.constructor._makeArrowhead());
    displayContainer.addElement(
      this.constructor._makeArrowhead('chaos-arrowhead', Chaos.COLOR));
    displayContainer.addElement(this.constructor._makeTextBgFilter());

    this._gridDisplay = new GridDisplay(
      displayContainer.getNewGroup('base-grid-group'));

    const cellPositioner = displayContainer.getCellPositioner();
    this._constraintDisplays = new Map();
    for (const displayClass of constraintDisplayOrder()) {
      const name = displayClass.name;
      const groupClass = name.toLowerCase() + '-group';
      const group = displayContainer.getNewGroup(groupClass);
      this._constraintDisplays.set(
        name, new displayClass(group, cellPositioner, inputManager));
    }
    displayContainer.addElement(
      this._constraintDisplays.get('Givens').getMask());

    this._borders = new BorderDisplay(
      displayContainer.getNewGroup('border-group'));

    this.clear();  // clear() to initialize.
  }

  reshape(geometry) {
    this._geometry = geometry;
    this._gridDisplay.reshape(geometry);
    for (const display of this._constraintDisplays.values()) {
      display.reshape(geometry);
    }
    this._borders.reshape(geometry);
  }

  // Reusable arrowhead marker.
  static _makeArrowhead(id = 'arrowhead', color = 'rgb(200, 200, 200)') {
    const arrowhead = createSvgElement('marker');
    arrowhead.id = id;
    arrowhead.setAttribute('refX', '3');
    arrowhead.setAttribute('refY', '2');
    arrowhead.setAttribute('markerWidth', '4');
    arrowhead.setAttribute('markerHeight', '5');
    arrowhead.setAttribute('orient', 'auto');
    const arrowPath = createSvgElement('path');
    arrowPath.setAttribute('d', 'M 0 0 L 3 2 L 0 4');
    arrowPath.setAttribute('fill', 'none');
    arrowPath.setAttribute('stroke-width', 1);
    arrowPath.setAttribute('stroke', color);
    arrowhead.appendChild(arrowPath);

    return arrowhead;
  }

  static _makeTextBgFilter() {
    const filter = createSvgElement('filter');
    filter.setAttribute('x', '0');
    filter.setAttribute('y', '0');
    filter.setAttribute('width', '1');
    filter.setAttribute('height', '1');
    filter.setAttribute('id', 'text-bg-filter');

    const flood = createSvgElement('feFlood');
    flood.setAttribute('flood-color', 'rgba(255,255,255,0.6)');
    filter.appendChild(flood);

    const composite = createSvgElement('feComposite');
    composite.setAttribute('in', 'SourceGraphic');
    filter.appendChild(composite);

    return filter;
  }

  clear() {
    for (const display of this._constraintDisplays.values()) {
      display.clear();
    }
  }

  removeConstraint(constraint, item) {
    if (!item) return;
    const displayClass = constraint.constructor.DISPLAY_CONFIG.displayClass;
    return this._constraintDisplays.get(displayClass).removeItem(item);
  }

  drawConstraint(constraint) {
    const config = constraint.constructor.DISPLAY_CONFIG;
    const item = this._constraintDisplays.get(
      config.displayClass).drawItem(constraint, config);
    return item;
  }

  makeConstraintIcon(constraint) {
    const config = constraint.constructor.DISPLAY_CONFIG;
    if (!config) return null;
    return this._constraintDisplays.get(
      config.displayClass).makeIcon(constraint, config);
  }
}