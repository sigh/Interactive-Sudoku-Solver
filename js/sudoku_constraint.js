const {
  memoize,
  MultiMap,
  arrayRemoveValue,
  arraysAreEqual,
  groupSortedBy,
  Base64Codec
} = await import('./util.js' + self.VERSION_PARAM);
const { CellGeometry, CellGraph, GEOMETRY_9x9, GEOMETRY_MAX } = await import('./cell_geometry.js' + self.VERSION_PARAM);
const { NFASerializer, javascriptSpecToNFA, nfaToJavascriptSpec } = await import('./nfa_builder.js' + self.VERSION_PARAM);

// A constraint set that cannot be built as written. Thrown by the parser and by the
// solver's handlers alike.
export class InvalidConstraintError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InvalidConstraintError';
  }
}

export class CellArgs {
  constructor(args, type) {
    const numArgs = args.length;
    if (!numArgs) {
      throw new Error('No cells provided for ' + type);
    }

    this._isLoop = false;
    if (args[numArgs - 1] === 'LOOP') {
      if (!SudokuConstraint[type].LOOPS_ALLOWED) {
        throw new Error('Loops are not allowed for ' + type);
      }
      args.pop();
      this._isLoop = true;
    }

    this._cells = args;
  }

  isLoop() {
    return this._isLoop;
  }

  cells() {
    return this._cells;
  }

  cellIds(geometry) {
    return this._cells.map(c => geometry.parseCellId(c).cellIndex);
  }
}

export class SudokuConstraintBase {
  static DESCRIPTION = '';
  static CATEGORY = 'Experimental';
  static DISPLAY_CONFIG = null;
  static LOOPS_ALLOWED = false;
  static IS_COMPOSITE = false;
  static MULTI_SEGMENT = false;
  // A puzzle can't have multiple constraints with the same
  // uniquenessKey. Uniqueness keys are specific to a constraint
  // type.
  // The UNIQUENESS_KEY_FIELD is a field that is used to generate the
  // uniqueness key for this constraint.
  // Use null if there are no uniqueness requirements.
  static UNIQUENESS_KEY_FIELD = null;

  // Determine if a list of cells is valid for this constraint class.
  // Used by LinesAndSets constraints. Takes (cells, geometry) arguments.
  static VALIDATE_CELLS_FN = null;

  // Determine if a geometry is valid for this constraint class.
  // Takes (geometry) argument, returns true if valid.
  static VALIDATE_SHAPE_FN = null;

  // Constraints defined in terms of the standard Sudoku grid; the builder
  // rejects them when the grid type is not 'Sudoku'.
  static REQUIRES_SUDOKU_GRID = false;

  constructor(...args) {
    this.args = args;
    this.type = this.constructor.name;
  }

  // Send only constructor inputs; the worker rebuilds derived instance fields.
  toWorkerData() {
    const data = { type: this.type, args: this.args };
    if (this.constructor.IS_COMPOSITE) {
      // resolveConstraint reads children separately and replaces args[0].
      data.args = [null, ...this.args.slice(1)];
      data.constraints = (this.constraints || []).map(c => c.toWorkerData());
    }
    return data;
  }

  static *makeFromArgs(args, geometry) {
    yield new this(...args);
  }

  // Generate a string for all the passed in constraints combined.
  // All constraints will be of the current type.
  // IMPORTANT: Serialize should not return more constraints than the input, as
  //            the output maybe included in an 'Or'.
  static serialize(constraints) {
    return constraints.map(
      c => this._argsToString(...c.args)).join('');
  }

  static _argsToString(...args) {
    let type = this.name;
    if (this === SudokuConstraint.Given) type = '';
    const arr = [type, ...args];
    return '.' + arr.join('~');
  }

  static uriEncodeArg(displayName) {
    const name = encodeURIComponent(displayName);
    return name.replace(/\./g, '%2E').replace(/~/g, '%7E');
  }

  static uriDecodeArg(name) {
    let displayName = name;
    try {
      displayName = decodeURIComponent(name);
    } catch (e) { }
    return displayName;
  }

  toString() {
    return this.constructor.serialize([this]);
  }

  forEachTopLevel(fn) {
    if (this.type === SudokuConstraint.Container.name) {
      this.constraints.forEach(c => c.forEachTopLevel(fn));
    } else {
      fn(this);
    }
  }

  toMap() {
    const cMap = new MultiMap();

    this.forEachTopLevel(c => {
      cMap.add(c.type, c);
    });

    return cMap.getMap();
  }

  getGeometry() {
    let shapeSpec = null;
    this.forEachTopLevel(c => {
      if (c.type === 'Shape') shapeSpec = c.shapeSpec;
    });

    // No Shape constraint means the default grid.
    return shapeSpec
      ? CellGeometry.fromShapeSpec(shapeSpec) : CellGeometry.newDefault();
  }

  static displayName() {
    return this.name.replace(/([a-z])([A-Z])/g, '$1 $2');
  }

  chipLabel() {
    let label = this.constructor.displayName();
    if (this.constructor.CATEGORY === 'Experimental') {
      label += ' (Experimental)';
    }
    return label;
  }

  uniquenessKeys() {
    const field = this.constructor.UNIQUENESS_KEY_FIELD;
    if (field === null) return [];
    const key = this[field];
    return Array.isArray(key) ? key : [key];
  }

  // Merge two constraints with the same uniqueness key. An identical repeat is
  // dropped; a conflicting one throws, since keeping either silently discards a
  // declaration (two Var groups with one prefix used to merge, and the givens
  // meant for one pinned the other). Subclasses with a real merge override this
  // (Given intersects).
  static mergeConstraints(existing, incoming) {
    const before = this.serialize([existing]);
    const after = this.serialize([incoming]);
    if (before === after) return existing;
    throw new InvalidConstraintError(
      `${this.displayName()} ${this.UNIQUENESS_KEY_FIELD} ` +
      `${existing[this.UNIQUENESS_KEY_FIELD]} declared twice: ${before} and ${after}`);
  }

  // Get the cells associated with this constraints.
  // Mainly for display purposes.
  getCells(geometry) {
    return this.cells || [];
  }

  // Whether `cells` can make up a constraint of this class.
  static isValidCells(cells, geometry) {
    return this.VALIDATE_CELLS_FN?.(cells, geometry) ?? cells.length > 1;
  }

  // Set-like constraints whose cells can be edited after creation (see
  // withCells).
  static CELLS_EDITABLE = false;

  // A copy of this constraint with `cells` in place of its cells.
  withCells(cells, geometry) {
    const fixedArgs = this.args.slice(0, this.constructor._numFixedArgs());
    return new this.constructor(...fixedArgs, ...cells);
  }

  // The number of leading non-cell arguments.
  static _numFixedArgs() {
    const config = this.ARGUMENT_CONFIG;
    return config ? (config.numArgs ?? 1) : 0;
  }

  // Whether constraints of this type can exist on the geometry.
  static isValidForShape(geometry) {
    if (this.REQUIRES_SUDOKU_GRID &&
      geometry.gridType !== CellGeometry.SUDOKU_GRID_TYPE) {
      return false;
    }
    return !this.VALIDATE_SHAPE_FN || this.VALIDATE_SHAPE_FN(geometry);
  }

  // Whether this constraint can exist on the geometry: its type is valid for
  // the shape, the groups it requires exist, and all its cells exist.
  isDefinedFor(geometry) {
    if (!this.constructor.isValidForShape(geometry)) {
      return false;
    }
    if (this.constructor.IS_COMPOSITE) {
      return this.constraints.every(c => c.isDefinedFor(geometry));
    }
    if (this.requiredVarCellPrefixes().some(
      prefix => !geometry.varCellsForGroup(prefix))) {
      return false;
    }
    try {
      for (const cellId of this.getCells(geometry)) {
        geometry.parseCellId(cellId);
      }
    } catch (e) {
      return false;
    }
    return true;
  }

  getVarCellGroups(geometry) {
    return [];
  }

  // Prefixes of the var cell groups which this constraint requires, but does
  // not define itself.
  requiredVarCellPrefixes() {
    return [];
  }

  // Return a new constraint shifted so that its first cell lands on
  // baseCellId. Each cell's offset from getCells(geometry)[0] is preserved.
  shiftCells(baseCellId, geometry) {
    const cells = this.getCells(geometry);
    if (cells.length === 0) return this;
    const graph = geometry.cellGraph();
    const baseCell = geometry.parseCellId(cells[0]).cellIndex;
    const targetCell = geometry.parseCellId(baseCellId).cellIndex;
    if (baseCell === targetCell) return this;
    const basePos = graph.cellPosition(baseCell);
    return this.makeShifted(cellId => {
      const cell = geometry.parseCellId(cellId).cellIndex;
      const cellPos = graph.cellPosition(cell);
      if (!cellPos || cellPos[2] !== basePos[2]) {
        throw new Error('Cannot shift cell: ' + cellId);
      }
      const shifted = graph.traverse(
        targetCell, cellPos[0] - basePos[0], cellPos[1] - basePos[1]);
      if (shifted === null) {
        throw new Error('Shifted cell is out of bounds.');
      }
      return geometry.makeCellIdFromIndex(shifted);
    });
  }

  makeShifted(shiftFn) {
    const newArgs = this.args.slice();
    for (let i = this.constructor._numFixedArgs(); i < newArgs.length; i++) {
      newArgs[i] = shiftFn(newArgs[i]);
    }
    return new this.constructor(...newArgs);
  }

  static _makeRegions(fn, numRegions, regionSize) {
    const regions = [];
    for (let r = 0; r < numRegions; r++) {
      const cells = [];
      for (let i = 0; i < regionSize; i++) {
        cells.push(fn(r, i));
      }
      regions.push(cells);
    }
    return regions;
  }

  static rowRegions = memoize(
    (geometry) => {
      const numRows = geometry.numRows;
      const numCols = geometry.numCols;
      return this._makeRegions((r, i) => r * numCols + i, numRows, numCols);
    },
    (geometry) => geometry.gridDimsStr);
  static colRegions = memoize(
    (geometry) => {
      const numRows = geometry.numRows;
      const numCols = geometry.numCols;
      return this._makeRegions((c, i) => i * numCols + c, numCols, numRows);
    },
    (geometry) => geometry.gridDimsStr);
  static boxRegions = memoize((geometry, size = null) => {
    // Only the Sudoku grid type has default box regions.
    if (geometry.gridType !== CellGeometry.SUDOKU_GRID_TYPE) return [];

    const numRows = geometry.numRows;
    const numCols = geometry.numCols;
    const effectiveSize = size ?? CellGeometry.defaultNumValues(numRows, numCols);

    const [boxHeight, boxWidth] = CellGeometry.boxDimsForSize(
      numRows, numCols, effectiveSize);
    if (!boxHeight) return [];

    const boxesPerRow = numCols / boxWidth;
    const numBoxes = geometry.numGridCells / effectiveSize;

    return this._makeRegions(
      (r, i) => {
        // r = box index, i = cell index within box
        const boxRow = Math.floor(r / boxesPerRow);
        const boxCol = r % boxesPerRow;
        const cellRow = Math.floor(i / boxWidth);
        const cellCol = i % boxWidth;
        return (boxRow * boxHeight + cellRow) * numCols + (boxCol * boxWidth + cellCol);
      }, numBoxes, effectiveSize);
  }, (geometry, size = null) => `${geometry.gridDimsStr}~${geometry.gridType}~${size ?? CellGeometry.defaultNumValues(geometry.numRows, geometry.numCols)}`);
  static disjointSetRegions = memoize((geometry, size = null) => {
    const numCols = geometry.numCols;
    const effectiveSize = size ?? CellGeometry.defaultNumValues(geometry.numRows, numCols);
    const [boxHeight, boxWidth] = CellGeometry.boxDimsForSize(
      geometry.numRows, numCols, effectiveSize);
    if (!boxHeight) return [];

    const numSets = effectiveSize;
    const numBoxes = geometry.numGridCells / effectiveSize;
    const boxesPerRow = numCols / boxWidth;
    // r = position within box (0 to effectiveSize-1)
    // i = box index (0 to numBoxes-1)
    return this._makeRegions(
      (r, i) => {
        const boxRow = (i / boxesPerRow) | 0;
        const boxCol = i % boxesPerRow;
        const posRow = (r / boxWidth) | 0;
        const posCol = r % boxWidth;
        return (boxRow * boxHeight + posRow) * numCols + boxCol * boxWidth + posCol;
      }, numSets, numBoxes);
  }, (geometry, size = null) => `${geometry.gridDimsStr}~${size ?? CellGeometry.defaultNumValues(geometry.numRows, geometry.numCols)}`);
  static square2x2Regions = memoize(
    (geometry) => {
      const numRows = geometry.numRows;
      const numCols = geometry.numCols;
      const regions = [];

      for (let i = 0; i < numRows - 1; i++) {
        for (let j = 0; j < numCols - 1; j++) {
          regions.push([
            geometry.cellIndex(i, j),
            geometry.cellIndex(i, j + 1),
            geometry.cellIndex(i + 1, j),
            geometry.cellIndex(i + 1, j + 1),
          ]);
        }
      }

      return regions;
    },
    (geometry) => geometry.gridDimsStr);

  static fullLineCellMap = memoize(
    (geometry) => {
      let map = new Map();
      const numRows = geometry.numRows;
      const numCols = geometry.numCols;

      const rowRegions = this.rowRegions(geometry);
      for (let row = 0; row < numRows; row++) {
        const cells = rowRegions[row].map(c => geometry.makeCellIdFromIndex(c));
        map.set(`R${row + 1},1`, cells);
        map.set(`R${row + 1},-1`, cells.slice().reverse());
      }
      const colRegions = this.colRegions(geometry);
      for (let col = 0; col < numCols; col++) {
        const cells = colRegions[col].map(c => geometry.makeCellIdFromIndex(c));
        map.set(`C${col + 1},1`, cells);
        map.set(`C${col + 1},-1`, cells.slice().reverse());
      }

      return map;
    },
    (geometry) => geometry.gridDimsStr);

  static _hasAdjacentCells(cells, geometry) {
    const graph = geometry.cellGraph();
    const cellIndices = cells.map(c => geometry.parseCellId(c).cellIndex);
    const cellSet = new Set(cellIndices);

    for (const cell of cellIndices) {
      if (graph.neighborCountIn(cell, cellSet) === 0) return false;
    }

    return true;
  }

  static _adjacentCellPairs(cells, geometry) {
    const graph = geometry.cellGraph();
    const cellIndices = cells.map(c => geometry.parseCellId(c).cellIndex);
    const cellSet = new Set(cellIndices);
    const pairs = [];
    for (const cell of cellIndices) {
      cellSet.delete(cell);
      for (const adj of graph.cellEdges(cell)) {
        if (cellSet.has(adj)) {
          pairs.push([cell, adj]);
        }
      }
    }
    return pairs;
  }

  static _cellsAre2x2Square(cells, geometry) {
    if (cells.length !== 4) return false;
    const graph = geometry.cellGraph();
    const cellIndices = new Set(cells.map(c => geometry.parseCellId(c).cellIndex));

    for (const cell of cellIndices) {
      if (graph.neighborCountIn(cell, cellIndices) !== 2) return false;
    }
    return true;
  }

  static _cellsAreValidCage(cells, geometry) {
    return cells.length > 1 && cells.length <= geometry.numValues;
  }
}

export class LineOptions {
  color = 'rgb(200, 200, 200)';
  width = 5;
  startMarker;
  endMarker;
  nodeMarker;
  midMarker;
  arrow = false;
  dashed = false;

  static DEFAULT_COLOR = 'rgb(200, 200, 200)';
  static THIN_LINE_WIDTH = 2;
  static THICK_LINE_WIDTH = 15;

  static FULL_CIRCLE_MARKER = 1;
  static EMPTY_CIRCLE_MARKER = 2;
  static SMALL_FULL_CIRCLE_MARKER = 3;
  static SMALL_EMPTY_CIRCLE_MARKER = 4;
  static DIAMOND_MARKER = 6;

  constructor(options) {
    Object.assign(this, options);
  }
}

export class ShadedRegionOptions {
  labelField;
  pattern;

  static DIAGONAL_PATTERN = 'diagonal-pattern';
  static SQUARE_PATTERN = 'square-pattern';
  static CHECKERED_PATTERN = 'checked-pattern';
  static HORIZONTAL_LINE_PATTERN = 'horizontal-line-pattern';

  constructor(options) {
    Object.assign(this, options);
  }
}

export class OutsideConstraintBase extends SudokuConstraintBase {
  static REQUIRES_SUDOKU_GRID = true;
  static CLUE_TYPE_DOUBLE_LINE = 'double-line';
  static CLUE_TYPE_DIAGONAL = 'diagonal';
  static CLUE_TYPE_SINGLE_LINE = 'single-line';

  static ZERO_VALUE_OK = false;
  static UNIQUENESS_KEY_FIELD = 'arrowId';
  static CLUE_TYPE = '';

  constructor(arrowId, value) {
    super(arrowId, value);
    this.arrowId = arrowId;
    this.value = parseInt(value);

    if (!Number.isInteger(this.value)) {
      throw Error('Invalid clue value: ' + value);
    }
    if (!this.constructor.ZERO_VALUE_OK && this.value === 0) {
      throw Error("Clue value can't be 0");
    }

    const idParts = arrowId.split(',');
    this.id = idParts[0];
    this.dir = idParts.length > 1 ? +idParts[1] : 0;
  }

  getCells(geometry) {
    const cls = this.constructor;
    switch (cls.CLUE_TYPE) {
      case cls.CLUE_TYPE_DOUBLE_LINE:
        return cls.fullLineCellMap(geometry).get(this.arrowId);
      case cls.CLUE_TYPE_DIAGONAL:
        return cls.cellMap(geometry)[this.id];
      case cls.CLUE_TYPE_SINGLE_LINE:
        return cls.fullLineCellMap(geometry).get(this.arrowId);
      default:
        throw Error('Unknown clue type');
    }
  }

  // Build an outside clue from the line of cells it covers, instead of its
  // canonical arrowId.
  static fromCells(value, cells, geometry) {
    const entries = this.CLUE_TYPE === this.CLUE_TYPE_DIAGONAL
      ? Object.entries(this.cellMap(geometry))
      : this.fullLineCellMap(geometry);
    const directional = this.CLUE_TYPE === this.CLUE_TYPE_DOUBLE_LINE;
    const reversed = cells.slice().reverse();
    for (const [arrowId, clueCells] of entries) {
      if (arraysAreEqual(clueCells, cells) ||
        (!directional && arraysAreEqual(clueCells, reversed))) {
        return new this(arrowId, value);
      }
    }
    throw Error(`No ${this.name} clue covers cells: ${cells.join(',')}`);
  }

  chipLabel() {
    if (this.constructor.CLUE_TYPE === this.constructor.CLUE_TYPE_DOUBLE_LINE) {
      const dir = this.dir;
      const arrowId = this.arrowId;

      let dirStr = '';
      if (arrowId[0] === 'C') {
        dirStr = dir > 0 ? '↓' : '↑';
      } else {
        dirStr = dir > 0 ? '→' : '←';
      }

      return `${this.constructor.displayName()} [${this.id} ${dirStr}${this.value}]`;
    } else {
      return super.chipLabel();
    }
  }

  static *makeFromArgs(args, geometry) {
    switch (this.CLUE_TYPE) {
      case this.CLUE_TYPE_DOUBLE_LINE:
        const rowCol = args[0];
        if (args[1]) {
          yield new this(rowCol + ',1', args[1]);
        }
        if (args[2]) {
          yield new this(rowCol + ',-1', args[2]);
        }
        break;
      case this.CLUE_TYPE_DIAGONAL:
        yield new this(args[1], args[0]);
        break;
      case this.CLUE_TYPE_SINGLE_LINE:
        yield new this(args[1] + ',1', args[0]);
        break;
      default:
        throw Error('Unknown clue type');
    }
  }

  static serialize(constraints) {
    const clueType = this.CLUE_TYPE;

    if (clueType !== this.CLUE_TYPE_DOUBLE_LINE) {
      return constraints.map(
        c => this._argsToString(c.value, c.id)).join('');
    }

    // Combine double line parts.
    const seenIds = new Map();
    for (const part of constraints) {
      const { id, arrowId, value } = part;
      const [, dir] = arrowId.split(',');
      const index = dir === '1' ? 1 : 2;

      if (seenIds.has(id)) {
        seenIds.get(id)[index] = value;
      } else {
        const args = [id, '', ''];
        args[index] = value;
        seenIds.set(id, args);
      }
    }

    return [...seenIds.values()].map(
      args => this._argsToString(...args)).join('');
  }
}

export class CompositeConstraintBase extends SudokuConstraintBase {
  static CATEGORY = 'Composite';
  static IS_COMPOSITE = true;
  static DISPLAY_CONFIG = {
    displayClass: 'BorderedRegion',
    inset: 2,
    opacity: 0.35,
    dashed: true,
  };

  // Create an allow-list for the types of constraints that can be inside a
  // composite.
  // Other types of constraints either:
  //  - Don't make sense to nest inside one (such as Shape)
  //  - Interact with other constraints that make them difficult to implement
  //    such as StrictKropki or constraints that define regions.
  //  - Or would just be a bit confusing to include given the above two caveats
  //    (such as Anti-knight). It is easier to ban everything in the layout
  //    panel.
  // ChaosConstruction handlers read shard state so can't be inside composites.
  static _ALLOWED_CATEGORIES = new Set(
    ['LinesAndSets', 'GivenCandidates', 'OutsideClue', 'Composite', 'Pairwise',
      'StateMachine']);

  static allowedConstraintClass(constraintClass) {
    return this._ALLOWED_CATEGORIES.has(constraintClass.CATEGORY);
  }

  static *makeFromArgs(...args) {
    // Composite constraints may have header arguments. We always store children
    // as the first argument and header args after.
    yield new this([], ...args);
  }

  constructor(constraints, ...headerArgs) {
    super(constraints, ...headerArgs);
    this.constraints = constraints || [];
    for (const c of this.constraints) {
      if (!this.constructor.allowedConstraintClass(c.constructor)) {
        throw Error(
          `Invalid constraint type in '${this.constructor.name}': ${c.type}`);
      }
    }
  }

  addChild(constraint) {
    this.constraints.push(constraint);
  }

  removeChild(constraint) {
    arrayRemoveValue(this.constraints, constraint);
  }

  getCells(geometry) {
    return this.constraints.flatMap(c => c.getCells(geometry));
  }

  makeShifted(shiftFn) {
    const shiftedChildren = this.constraints.map(
      c => c.makeShifted(shiftFn));
    return new this.constructor(shiftedChildren, ...this.args.slice(1));
  }

}

class ChaosConstraintBase extends SudokuConstraintBase {
  static CATEGORY = 'ChaosConstruction';
  static VALIDATE_CELLS_FN = (cells, geometry) => {
    const regionCells = geometry.varCellsForGroup('CC');
    if (!regionCells || cells.length < 1) return false;

    const regionCellOffset = regionCells[0];
    const regionCellLimit = regionCellOffset + regionCells.length;
    const controlCell = geometry.parseCellId(cells[0]).cellIndex;
    if (controlCell >= regionCellOffset && controlCell < regionCellLimit) return false;

    let kind = 0;
    for (let i = 1; i < cells.length; i++) {
      const cell = geometry.parseCellId(cells[i]).cellIndex;
      const cellKind = cell < geometry.numGridCells ? 1
        : cell >= regionCellOffset && cell < regionCellLimit ? 2
          : 0;
      if (!cellKind || (kind && kind !== cellKind)) return false;
      kind = cellKind;
    }
    return true;
  };

  static ARGUMENT_CONFIG = {
    options: [
      { value: 0, text: 'Include first cell' },
      { value: 1, text: 'Exclude first cell' },
    ],
  };

  constructor(gridCell, offset, ...cells) {
    // offset is optional: undefined or '' means 0. Omitted entirely for control-only form.
    if (offset !== undefined) {
      super(gridCell, offset, ...cells);
    } else {
      super(gridCell);
    }
    this.offset = +offset || 0;
    if (this.offset !== 0 && this.offset !== 1) {
      throw new Error(`${this.constructor.name} offset must be 0 or 1.`);
    }
    // cells may be given as groups (e.g. ChaosArrow arms); cells is their union.
    this.cells = [gridCell, ...cells.flat()];
  }

  makeShifted(shiftFn) {
    const [gridCell, offset, ...cells] = this.args;
    if (offset !== undefined) {
      return new this.constructor(shiftFn(gridCell), offset, ...cells.map(shiftFn));
    }
    return new this.constructor(shiftFn(gridCell));
  }

  requiredVarCellPrefixes() {
    return ['CC'];
  }

  getCells(geometry) {
    const regionCells = geometry.varCellsForGroup('CC');
    // Without the region cells, only the control cell can be resolved.
    if (!regionCells) return [this.cells[0]];

    const regionCellOffset = regionCells[0];
    const ccCells = this.expandedRegionCells(geometry);
    const gridCells = ccCells.map(cellId => geometry.makeCellIdFromIndex(
      geometry.parseCellId(cellId).cellIndex - regionCellOffset));
    return [this.cells[0], ...gridCells, ...ccCells];
  }
}

// A value-list argument (a number, a flat array, or the serialized '1_2'
// string) as its serialized form. Throws unless every value is an integer.
const valueListArg = (name, values) => {
  if (Array.isArray(values) && values.some(v => Array.isArray(v))) {
    throw Error(`${name} values must be a flat value set`);
  }
  const str = Array.isArray(values) ? values.join('_') : String(values);
  if (!str.split('_').every(v => /^-?\d+$/.test(v))) {
    throw Error(`${name} values must be integers: ${values}`);
  }
  return str;
};

export class SudokuConstraint {

  static Container = class Container extends SudokuConstraintBase {
    static DESCRIPTION = "Container for constraints. Do not use directly.";
    static CATEGORY = null;
    static IS_COMPOSITE = true;

    constructor(constraints) {
      super(constraints);
      this.constraints = constraints;
    }

    static allowedConstraintClass(constraintClass) {
      return true;
    }

    static serialize(constraints) {
      const constraintMap = new MultiMap();
      for (const c of constraints) {
        for (const cc of c.constraints) {
          constraintMap.add(cc.constructor, cc);
        }
      }

      const parts = [];
      for (const [cls, constraints] of constraintMap) {
        parts.push(cls.serialize(constraints));
      }
      return parts.join('');
    }

    getCells(geometry) {
      return this.constraints.flatMap(c => c.getCells(geometry));
    }
  }

  static Or = class Or extends CompositeConstraintBase {
    static DESCRIPTION = (
      "At least one of the contained constraints must be satisfied.");

    static _serializeSingle(constraint) {
      const parts = [];
      // We can't combine any constraints within an 'Or'.
      for (const c of constraint.constraints) {
        parts.push(c.constructor.serialize([c]));
      }

      return `.${this.name}${parts.join('')}.End`;
    }

    static serialize(constraints) {
      return constraints.map(c => this._serializeSingle(c)).join('');
    }
  }

  static And = class And extends CompositeConstraintBase {
    static DESCRIPTION = (
      "All the contained constraints must be satisfied.");

    static serialize(constraints) {
      // For 'And' we can combine all the constraints.
      const constraintMap = new MultiMap();
      for (const c of constraints) {
        for (const cc of c.constraints) {
          constraintMap.add(cc.constructor, cc);
        }
      }

      const parts = [];
      for (const [cls, constraints] of constraintMap) {
        parts.push(cls.serialize(constraints));
      }

      return `.${this.name}${parts.join('')}.End`;
    }
  }

  static Replicate = class Replicate extends CompositeConstraintBase {
    static DESCRIPTION = (`
      Replicates the contained constraints onto target cells.
      The children define a template; for each target cell, the template
      is shifted so that the origin maps to that target.
    `);
    static _ALLOWED_CATEGORIES = new Set(
      [...super._ALLOWED_CATEGORIES].filter(c => c !== 'OutsideClue'));
    static CELLS_EDITABLE = true;
    // Any targets are valid, including none.
    static VALIDATE_CELLS_FN = () => true;

    constructor(constraints, targetBitset, origin) {
      super(constraints || [], targetBitset, origin);
      this.targetBitset = String(targetBitset || '');
      this.origin = origin || 'R1C1';
    }

    withCells(cells, geometry) {
      return new this.constructor(
        [...this.constraints],
        this.constructor.encodeTargetCells(cells, this.origin, geometry),
        this.origin);
    }

    chipLabel() {
      if (this.origin === 'R1C1') return 'Replicate';
      return `Replicate ${CellGeometry.displayCellId(this.origin)}`;
    }

    getCells(geometry) {
      return this.constructor.decodeTargetCells(this.targetBitset, this.origin, geometry)
        .map(c => geometry.makeCellIdFromIndex(c));
    }

    static decodeTargetCells(encoded, origin, locator) {
      if (!encoded) return [];
      const originIdx = locator.parseCellId(origin).cellIndex;
      const str = String(encoded);
      const numWords = str.length;
      const arr = new Uint8Array(numWords);
      try {
        Base64Codec.decodeTo6BitArray(str, arr);
      } catch (e) {
        throw new Error('Invalid Replicate bitset: ' + e);
      }
      const cells = [];
      for (let i = 0; i < numWords * 6; i++) {
        if (arr[i / 6 | 0] & (1 << (i % 6))) cells.push(originIdx + i);
      }
      return cells;
    }

    static encodeTargetCells(cellIds, origin, locator) {
      if (!cellIds.length) return '';
      const originIdx = locator.parseCellId(origin).cellIndex;
      const offsets = cellIds.map(id => locator.parseCellId(id).cellIndex - originIdx);
      if (offsets.some(o => o < 0)) {
        throw new Error('Replicate targets must not precede the origin in the group.');
      }
      const maxOffset = Math.max(...offsets);
      const len = Base64Codec.lengthOf6BitArray(maxOffset + 1);
      const arr = new Uint8Array(len);
      for (const offset of offsets) {
        arr[(offset / 6) | 0] |= (1 << (offset % 6));
      }
      let end = arr.length;
      while (end > 0 && arr[end - 1] === 0) end--;
      return Base64Codec.encode6BitArray(Array.from(arr.slice(0, end)));
    }

    static _serializeSingle(constraint) {
      const constraintMap = new MultiMap();
      for (const cc of constraint.constraints) {
        constraintMap.add(cc.constructor, cc);
      }
      const parts = [];
      for (const [cls, constraints] of constraintMap) {
        parts.push(cls.serialize(constraints));
      }
      const headerArgs = [constraint.targetBitset];
      if (constraint.origin !== 'R1C1') {
        headerArgs.push(constraint.origin);
      }
      return `.${this.name}~${headerArgs.join('~')}${parts.join('')}.End`;
    }

    static serialize(constraints) {
      return constraints.map(c => this._serializeSingle(c)).join('');
    }
  }

  static End = class End extends SudokuConstraintBase {
    static DESCRIPTION = (
      "Marks the end of a composite constraint group.");
  }

  static Jigsaw = class Jigsaw extends SudokuConstraintBase {
    static DESCRIPTION = (
      "An irregular region which must contain all digits without repetition.");
    static CATEGORY = 'Region';
    static REQUIRES_SUDOKU_GRID = true;
    static DISPLAY_CONFIG = { displayClass: 'Jigsaw' };
    static UNIQUENESS_KEY_FIELD = 'cells';
    // Layout symbol for a cell in no region; never a valid region index.
    static UNCLAIMED_CELL = '_';

    constructor(shapeSpec, ...cells) {
      super(shapeSpec, ...cells);
      this.shapeSpec = shapeSpec;
      this.cells = cells;
    }

    chipLabel() { return ''; }

    static *makeFromArgs(args, geometry) {
      // Legacy format: .Jigsaw~<shapeSpec>~<layout>
      // New format:    .Jigsaw~<layout>
      // The layout has one character per cell: a region index digit, or
      // UNCLAIMED_CELL for a cell in no region.
      // Ignore any legacy leading argument(s) and take the layout as the last
      // argument.
      if (args.length < 1 || args.length > 2) {
        throw Error('Invalid jigsaw constraint args');
      }
      const layoutStr = args[args.length - 1];

      if (layoutStr.length !== geometry.numGridCells) {
        throw Error(
          `Jigsaw layout expects ${geometry.numGridCells} cells, ` +
          `but layout has ${layoutStr.length}`);
      }

      const hasUnclaimedCells = layoutStr.includes(this.UNCLAIMED_CELL);

      const map = new MultiMap();
      for (let i = 0; i < layoutStr.length; i++) {
        if (layoutStr[i] === this.UNCLAIMED_CELL) continue;
        map.add(layoutStr[i], i);
      }

      // If all the cells in the grid are in one region, then no constraint
      // is needed.
      if (map.size === 1 && !hasUnclaimedCells) return;

      const maxRegionSize = geometry.numValues;
      const minRegionSize = CellGeometry.defaultNumValues(
        geometry.numRows, geometry.numCols);

      // Legacy strings mark unclaimed cells like an ordinary region, so
      // tolerate one odd-sized region unless UNCLAIMED_CELL is in use.
      let allowOtherRegionSize = !hasUnclaimedCells;
      for (const [, region] of map) {
        const len = region.length;
        if (len >= minRegionSize && len <= maxRegionSize) {
          yield new this(
            geometry.name,
            ...region.map(c => geometry.makeCellIdFromIndex(c)));
        } else if (allowOtherRegionSize) {
          allowOtherRegionSize = false;
        } else {
          throw Error('Inconsistent region sizes in jigsaw layout');
        }
      }
    }

    static serialize(parts) {
      if (!parts.length) return '';

      // Get geometry from the first constraint's shapeSpec.
      const shapeSpec = parts[0].shapeSpec;
      const geometry = CellGeometry.fromShapeSpec(shapeSpec);

      // Fill parts grid such that each cell has a reference to the part.
      const partsGrid = new Array(geometry.numGridCells).fill(null);
      for (const part of parts) {
        for (const cellId of part.cells) {
          const { cellIndex } = geometry.parseCellId(cellId);
          partsGrid[cellIndex] = part;
        }
      }

      // Create an indexMap by iterating the cells in order.
      // This ensures that we create a consistent index independent of the
      // order of the parts or cells inside the parts.
      const indexMap = new Map();
      partsGrid.forEach((part) => {
        // Create a new index when we first encounter a part.
        if (part !== null && !indexMap.has(part)) {
          const index = indexMap.size;
          indexMap.set(part, index.toString(geometry.numValues + 1));
        }
      });

      const layoutStr = partsGrid.map(
        part => part === null ? this.UNCLAIMED_CELL : indexMap.get(part)).join('');
      return this._argsToString(layoutStr);
    }
  }

  static Thermo = class Thermo extends SudokuConstraintBase {
    static DESCRIPTION = (
      "Values must be in increasing order starting at the bulb.");
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'Thermo',
      color: 'rgb(220, 220, 220)',
      width: LineOptions.THICK_LINE_WIDTH,
      startMarker: LineOptions.FULL_CIRCLE_MARKER,
    };

    constructor(...cells) {
      super(...cells);
      this.cells = cells;
    }

    static displayName() {
      return 'Thermometer';
    }
  }

  static Whisper = class Whisper extends SudokuConstraintBase {
    static DESCRIPTION = (
      "Adjacent values on the line must differ by at least the given difference.");
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'GenericLine',
      color: 'rgb(255, 200, 255)',
    };
    static ARGUMENT_CONFIG = {
      label: 'difference',
      default: 5,
    };

    constructor(difference, ...cells) {
      // German whisper lines omit the difference, so the
      // first argument is actually a cell
      if (!Number.isFinite(+difference)) {
        cells.unshift(difference);
        difference = 5;
      }
      super(difference, ...cells);
      this.cells = cells;
      this.difference = +difference;
    }

    static fnKey = memoize((difference, numValues, valueOffset = 0) =>
      fnToBinaryKey(
        (a, b) => a >= b + difference || a <= b - difference,
        numValues, valueOffset)
    );

    chipLabel() {
      return `Whisper (${this.difference})`;
    }
  }

  static Renban = class Renban extends SudokuConstraintBase {
    static DESCRIPTION = (
      "Digits on the line must be consecutive and non-repeating, in any order.");
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'GenericLine',
      color: 'rgb(230, 190, 155)',
    };

    constructor(...cells) {
      super(...cells);
      this.cells = cells;
    }

    static fnKey = memoize((numCells, numValues, valueOffset = 0) =>
      fnToBinaryKey(
        (a, b) => Math.abs(a - b) < numCells && a !== b,
        numValues, valueOffset)
    );
  }

  static Modular = class Modular extends SudokuConstraintBase {
    static DESCRIPTION = (
      `Every sequential group of 'mod' cells on the line must have
       different values when taken modulo 'mod'.
       With the default mod = 3, every group of three cells on the line must
       contain one digit from each of the sets 147, 258, and 369.`);
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'GenericLine',
      color: 'rgb(230, 190, 155)',
      dashed: true,
    };
    static ARGUMENT_CONFIG = {
      label: 'mod',
      default: 3,
    };

    constructor(mod, ...cells) {
      super(mod, ...cells);
      this.cells = cells;
      this.mod = +mod;
      if (!(this.mod >= 1)) {
        throw new Error('Modular requires mod >= 1. Got: ' + mod);
      }
    }

    static displayName() {
      return 'Modular Line';
    }

    chipLabel() {
      return `Modular (${this.mod})`;
    }

    static neqFnKey = memoize((mod, numValues, valueOffset = 0) =>
      fnToBinaryKey(
        (a, b) => (a % mod) !== (b % mod),
        numValues, valueOffset)
    );

    static eqFnKey = memoize((mod, numValues, valueOffset = 0) =>
      fnToBinaryKey(
        (a, b) => (a % mod) === (b % mod),
        numValues, valueOffset)
    );
  }

  static Entropic = class Entropic extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Every sequential group of 3 cells on the line must have different
      values from the groups {1,2,3}, {4,5,6}, and {7,8,9}.`)
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'GenericLine',
      color: 'rgb(255, 100, 255)',
      dashed: true,
    };
    static VALIDATE_CELLS_FN = (cells, geometry) => (
      geometry.numValues === 9 && geometry.valueOffset === 0);

    constructor(...cells) {
      super(...cells);
      this.cells = cells;
    }

    static displayName() {
      return 'Entropic Line';
    }

    static fnKey = memoize((numValues) =>
      fnToBinaryKey(
        (a, b) => (((a - 1) / 3) | 0) !== (((b - 1) / 3) | 0),
        numValues)
    );
  }

  static RegionSumLine = class RegionSumLine extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Values on the line have an equal sum N within each
      box it passes through. If a line passes through the
      same box more than once, each individual segment of
      such a line within that box sums to N separately.

      If the grid has no boxes, then jigsaw regions are used instead.`);
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'GenericLine',
      color: 'rgb(100, 200, 100)',
    };

    constructor(...cells) {
      super(...cells);
      this.cells = cells;
    }
  }

  static Between = class Between extends SudokuConstraintBase {
    static DESCRIPTION = (`
        Values on the line must be strictly between the values in the circles.`);
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'GenericLine',
      color: 'rgb(200, 200, 255)',
      startMarker: LineOptions.EMPTY_CIRCLE_MARKER,
      endMarker: LineOptions.EMPTY_CIRCLE_MARKER
    };

    constructor(...cells) {
      super(...cells);
      this.cells = cells;
    }
  }

  static Lockout = class Lockout extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Values on the line must be not be between the values in the diamonds.
      The values in the diamonds must differ by the difference given.`);
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'GenericLine',
      color: 'rgb(200, 200, 255)',
      startMarker: LineOptions.DIAMOND_MARKER,
      endMarker: LineOptions.DIAMOND_MARKER
    };
    static ARGUMENT_CONFIG = {
      label: 'min diff',
      default: 4,
    };

    constructor(minDiff, ...cells) {
      super(minDiff, ...cells);
      this.cells = cells;
      this.minDiff = minDiff;
    }

    static displayName() {
      return 'Lockout Line';
    }

    chipLabel() {
      return `Lockout (${this.minDiff})`;
    }
  }

  static Palindrome = class Palindrome extends SudokuConstraintBase {
    static DESCRIPTION = (`
      The values along the line form a palindrome.`);
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'GenericLine',
      color: 'rgb(200, 200, 255)',
    };

    constructor(...cells) {
      super(...cells);
      this.cells = cells;
    }

    static fnKey = memoize((numValues, valueOffset = 0) =>
      fnToBinaryKey((a, b) => a === b, numValues, valueOffset)
    );
  }

  static Zipper = class Zipper extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Digits which are equal distance from the center of the zipper have the
      same sum. For odd length lines, the center digit is the sum.`);
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'GenericLine',
      color: 'rgb(180, 180, 255)',
      midMarker: true,
    };

    constructor(...cells) {
      super(...cells);
      this.cells = cells;
    }
  }

  static SumLine = class SumLine extends SudokuConstraintBase {
    static DESCRIPTION = (`
      The line can be divided into segments that each sum to the given sum.`);
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'GenericLine',
      color: 'rgb(100, 200, 100)',
      dashed: true,
    };
    static ARGUMENT_CONFIG = {
      label: 'sum',
      default: 10,
    };

    static LOOPS_ALLOWED = true;

    constructor(sum, ...cells) {
      super(sum, ...cells);
      this.cells = cells;
      this.sum = sum;
    }

    chipLabel() {
      return `Sum Line (${this.sum})`;
    }
  }

  static Regex = class Regex extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Digits along the line, read in order, must match the provided regular
      expression. Grouping '()', alternation '|', wildcard '.', character
      classes '[...]', and the quantifiers '*', '+', '?', and '{n}', '{n,}',
      '{n,m}' are supported.`);
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'CustomLine',
      nodeMarker: LineOptions.SMALL_EMPTY_CIRCLE_MARKER,
      dashed: '0.5 2 2 2',
    };
    static ARGUMENT_CONFIG = {
      label: 'pattern',
      long: true,
    };

    constructor(pattern, ...cells) {
      pattern = String(pattern ?? '').replace(/\s/g, '');
      super(pattern, ...cells);
      this.pattern = pattern;
      this.cells = cells;
    }

    displayKey() {
      return this.pattern;
    }

    chipLabel() {
      return `Regex (${this.pattern})`;
    }

    static encodePattern(pattern) {
      // Use Base64 encoding for the pattern.
      // This creates shorter URLs. They aren't human readable, but any
      // escaping scheme would have the same issue.
      return Base64Codec.encodeString(pattern);
    }

    static decodePattern(encodedPattern) {
      let decoded = '';
      try {
        if (encodedPattern.includes('%') || encodedPattern.includes('.')) {
          // For backward compatibility, keep the old URL-encoded format.
          decoded = decodeURIComponent(encodedPattern);
        } else {
          decoded = Base64Codec.decodeToString(encodedPattern);
        }
      } catch (err) {
        throw new Error('Invalid encoded regex pattern. ' + err);
      }
      return decoded;
    }

    static *makeFromArgs(args, geometry) {
      const [patternToken, ...items] = args;
      const pattern = this.decodePattern(patternToken);

      let cells = [];
      const flush = () => {
        if (cells.length) {
          const constraint = new this(pattern, ...cells);
          cells = [];
          return constraint;
        }
        return null;
      };

      for (const item of items) {
        if (!item.length) {
          const constraint = flush();
          if (constraint) yield constraint;
          continue;
        }
        cells.push(item);
      }

      const constraint = flush();
      if (constraint) yield constraint;
    }

    static serialize(constraints) {
      const sortedConstraints = [...constraints].sort();

      const parts = [];
      for (const group of groupSortedBy(sortedConstraints, c => c.pattern)) {
        const pattern = group[0].pattern;
        const encodedPattern = this.encodePattern(pattern);

        const items = [];
        let first = true;
        for (const constraint of group) {
          if (!first) items.push('');
          items.push(...constraint.cells);
          first = false;
        }

        parts.push(this._argsToString(encodedPattern, ...items));
      }

      return parts.join('');
    }
  }

  static NFA = class NFA extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Digits along the line, read in order, must be accepted by the provided
      Non-deterministic finite automaton (NFA).`);
    static CATEGORY = 'StateMachine';
    static CHIP_ACTION = { icon: 'img/publish-48.png', title: 'Load into panel' };
    static DISPLAY_CONFIG = {
      displayClass: 'CustomLine',
      nodeMarker: LineOptions.SMALL_EMPTY_CIRCLE_MARKER,
      dashed: '0.5 2 2 2',
      splitFn: (constraint) => constraint.segments,
    };
    static ARGUMENT_CONFIG = {
      numArgs: 2,
    };

    // Segments are cell-id arrays. A flat cell list is also accepted (and split
    // on the separator) for the serializer and for backward compatibility.
    constructor(encodedNFA, name, ...segments) {
      if (segments.length > 0 && !Array.isArray(segments[0])) {
        segments = splitSegments(segments);
      }
      // `cells` (flat, with separators) is consumed by the named-group
      // serializer; segments are the structured form.
      const cells = joinSegments(segments);
      super(encodedNFA, name, ...cells);
      this.encodedNFA = encodedNFA;
      this.name = name;
      this.segments = segments;
      this.cells = cells;
    }

    getCells(geometry) {
      return this.segments.flat();
    }

    makeShifted(shiftFn) {
      return new NFA(this.encodedNFA, this.name,
        ...this.segments.map(segment => segment.map(shiftFn)));
    }

    displayKey() {
      return this.encodedNFA;
    }

    static _countStates = memoize((encodedNFA) => {
      return NFASerializer.deserialize(encodedNFA).numStates();
    });

    static displayName() {
      return 'State Machine';
    }

    chipLabel() {
      const name = this.name ? ` "${this.name}"` : '';
      const numStates = this.constructor._countStates(this.encodedNFA);
      return `NFA${name} (${numStates} states)`;
    }

    // numValues may also be a CellGeometry or Shape constraint, which then
    // supplies both the value count and the default valueOffset.
    static encodeSpec(spec, numValues, { valueOffset, multiSegment = false } = {}) {
      try {
        const range = resolveValueRange(numValues, valueOffset);
        const nfa = javascriptSpecToNFA(
          spec, range.numValues,
          { valueOffset: range.valueOffset, multiSegment });
        return NFASerializer.serialize(nfa);
      } catch (err) {
        const specStr = typeof spec === 'string'
          ? spec
          : Object.entries(spec).map(
            ([k, v]) => `${k}: ${typeof v === 'function' ? v : JSON.stringify(v)}`).join('\n');
        err.message = `${err.message}\nWhile compiling NFA spec:\n${specStr}`;
        throw err;
      }
    }

    static *makeFromArgs(args, geometry) {
      const [encodedNFA, ...items] = args;

      for (const group of parseNamedCellGroups(items, this.uriDecodeArg)) {
        yield new this(encodedNFA, group.name, ...group.cells);
      }
    }

    static serialize(constraints) {
      return serializeNamedCellGroups(
        constraints,
        c => c.encodedNFA,
        name => this.uriEncodeArg(name),
        (encodedNFA, items) => this._argsToString(encodedNFA, ...items));
    }
  }

  static NoBoxes = class NoBoxes extends SudokuConstraintBase {
    static DESCRIPTION = (`
      No standard box regions.`);
    static CATEGORY = 'LayoutCheckbox';
    static REQUIRES_SUDOKU_GRID = true;
    static DISPLAY_CONFIG = { displayClass: 'DefaultRegions' };
    static UNIQUENESS_KEY_FIELD = 'type';
  }

  static ChaosConstruction = class ChaosConstruction extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Construct orthogonally connected jigsaw regions with no repeated values.
      Region size defaults to the larger grid dimension and can be overridden
      with RegionSize; changing the value range does not change region size.`);
    static CATEGORY = 'LayoutCheckbox';
    static REQUIRES_SUDOKU_GRID = true;
    static UNIQUENESS_KEY_FIELD = 'type';

    getVarCellGroups(geometry) {
      return [{
        prefix: 'CC',
        label: 'Chaos regions',
        count: geometry.numGridCells,
        columns: geometry.numCols,
      }];
    }
  }

  static ChaosArrow = class ChaosArrow extends ChaosConstraintBase {
    static DESCRIPTION = (`
      The first cell is a control cell giving
      a run length across one or more arms. The remaining cells are Chaos
      Construction region cells which define the arms.
      If only a control cell is given then arms are generated for all four
      orthogonal directions.
      As a convenience in the UI, the arm cells can be grid cells and they
      will be mapped appropriately.`);
    static DISPLAY_CONFIG = {
      displayClass: 'Chaos',
      multiArrow: true,
    };

    constructor(gridCell, offset, ...arms) {
      // Accept either arm groups, or a flat cell list as a single arm.
      if (arms.length && !Array.isArray(arms[0])) arms = [arms];
      super(gridCell, offset, ...arms);
      this.arms = arms;
    }

    static *makeFromArgs(args, geometry) {
      const [gridCell, offset, ...flat] = args;
      yield new this(gridCell, offset, ...splitSegments(flat));
    }

    static serialize(constraints) {
      return constraints.map(
        c => this._argsToString(c.cells[0], c.offset, ...joinSegments(c.arms))
      ).join('');
    }

    makeShifted(shiftFn) {
      return new this.constructor(
        shiftFn(this.cells[0]), this.offset,
        ...this.arms.map(arm => arm.map(shiftFn)));
    }

    expandedArms(geometry) {
      if (this.arms.length) return this.arms;

      const regionCells = geometry.varCellsForGroup('CC');
      const graph = geometry.cellGraph();
      const controlCell = geometry.parseCellId(this.cells[0]).cellIndex;
      return [CellGraph.LEFT, CellGraph.RIGHT, CellGraph.UP, CellGraph.DOWN].map(direction => {
        const arm = [];
        for (let cell = controlCell; cell !== null; cell = graph.adjacent(cell, direction)) {
          arm.push(geometry.makeCellIdFromIndex(regionCells[cell]));
        }
        return arm;
      });
    }

    expandedRegionCells(geometry) {
      return this.expandedArms(geometry).flat();
    }
  }

  static ChaosCount = class ChaosCount extends ChaosConstraintBase {
    static DESCRIPTION = (`
      The first cell is a control cell giving
      how many of the selected Chaos Construction region cells match the
      first selected region cell.
      If a single grid cell is selected then it will
      count the surrounding 3x3 area of region cells.
      As a convenience in the UI, the counted cells can be grid cells and they
      will be mapped appropriately.`);
    static DISPLAY_CONFIG = {
      displayClass: 'Chaos',
      borderedRegion: true,
    };

    expandedRegionCells(geometry) {
      if (this.cells.length > 1) return this.cells.slice(1);

      const regionCells = geometry.varCellsForGroup('CC');
      const graph = geometry.cellGraph();
      const controlCell = geometry.parseCellId(this.cells[0]).cellIndex;
      const neighbors = [
        controlCell,
        graph.adjacent(controlCell, CellGraph.UP),
        graph.adjacent(controlCell, CellGraph.DOWN),
        graph.adjacent(controlCell, CellGraph.LEFT),
        graph.adjacent(controlCell, CellGraph.RIGHT),
        graph.diagonal(controlCell, CellGraph.UP, CellGraph.LEFT),
        graph.diagonal(controlCell, CellGraph.UP, CellGraph.RIGHT),
        graph.diagonal(controlCell, CellGraph.DOWN, CellGraph.LEFT),
        graph.diagonal(controlCell, CellGraph.DOWN, CellGraph.RIGHT),
      ];
      return neighbors.filter(c => c !== null)
        .map(c => geometry.makeCellIdFromIndex(regionCells[c]));
    }
  }

  static RegionSize = class RegionSize extends SudokuConstraintBase {
    static DESCRIPTION = (`
      The size of default boxes. Jigsaw pieces must be of this size.`);
    static CATEGORY = 'Region';
    static REQUIRES_SUDOKU_GRID = true;
    static DISPLAY_CONFIG = { displayClass: 'DefaultRegions' };
    static UNIQUENESS_KEY_FIELD = 'type';

    constructor(size) {
      super(size);
      if (arguments.length > 1) {
        throw new Error(
          `RegionSize accepts one argument: the region cell count; got ${arguments.length}`);
      }
      this.size = +size;
    }
  }

  static RegionSameValues = class RegionSameValues extends SudokuConstraintBase {
    static DESCRIPTION = (`
      All the largest-size regions (which could include rows, columns, boxes and
      jigsaw pieces) must contain the same set of values.`);
    static CATEGORY = 'Region';
    static REQUIRES_SUDOKU_GRID = true;
    static UNIQUENESS_KEY_FIELD = 'type';
  }

  static StrictKropki = class StrictKropki extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Only explicitly marked cell pairs satisfy Kropki (black/white dot)
      constraints.`);
    static CATEGORY = 'Global';
    static UNIQUENESS_KEY_FIELD = 'type';

    static fnKey = memoize((numValues, valueOffset = 0) =>
      fnToBinaryKey(
        (a, b) => a !== b * 2 && b !== a * 2 && b !== a - 1 && b !== a + 1,
        numValues, valueOffset)
    );
  }

  static StrictXV = class StrictXV extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Only explicitly marked cell pairs satisfy XV constraints.`);
    static CATEGORY = 'Global';
    static UNIQUENESS_KEY_FIELD = 'type';

    static fnKey = memoize((numValues, valueOffset = 0) =>
      fnToBinaryKey(
        (a, b) => a + b !== 5 && a + b !== 10,
        numValues, valueOffset)
    );
  }

  static Shape = class Shape extends SudokuConstraintBase {
    static DESCRIPTION = (
      `The dimensions, value range and grid type of the grid.`);
    static CATEGORY = 'Shape';
    static UNIQUENESS_KEY_FIELD = 'type';
    static _DEFAULT_SPECS = new Set([
      GEOMETRY_9x9.name,
      `${GEOMETRY_9x9.gridDimsStr}~${GEOMETRY_9x9.numValues}`,
      `${GEOMETRY_9x9.gridDimsStr}~1-${GEOMETRY_9x9.numValues}`,
    ]);

    constructor(gridDims, valueRange, gridType) {
      // Trailing empty args are elided so the spec is canonical.
      const args = [gridDims];
      if (valueRange || gridType) args.push(valueRange || '');
      if (gridType) args.push(gridType);
      super(...args);

      this.shapeSpec = args.join('~');
    }

    static *makeFromArgs(args, geometry) {
      // Reconstruct shapeSpec from args the same way the constructor does,
      // and verify it matches the already-parsed geometry.
      const constraint = new this(...args);
      if (CellGeometry.fromShapeSpec(constraint.shapeSpec).name !== geometry.name) {
        throw Error('Inconsistent Shape constraints.');
      }

      yield constraint;
    }

    static serialize(constraints) {
      if (constraints.length !== 1) {
        throw Error('Only one Shape constraint is allowed');
      }

      const c = constraints[0];
      if (this._DEFAULT_SPECS.has(c.shapeSpec)) {
        return '';
      }

      return super.serialize(constraints);
    }
  }

  static Windoku = class Windoku extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Values in the 3x3 windoku boxes must be uniques.`);
    static CATEGORY = 'LayoutCheckbox';
    static REQUIRES_SUDOKU_GRID = true;
    static DISPLAY_CONFIG = { displayClass: 'Windoku' };
    static UNIQUENESS_KEY_FIELD = 'type';
    static VALIDATE_SHAPE_FN = (geometry) => geometry.isSquare();

    static regions = memoize((geometry, size = null) => {
      const numRows = geometry.numRows;
      const numCols = geometry.numCols;
      const effectiveSize = size ?? geometry.numValues;
      const [boxHeight, boxWidth] = CellGeometry.boxDimsForSize(
        numRows, numCols, effectiveSize);
      if (!boxHeight) return [];

      const regions = [];

      for (let i = 1; i + boxWidth < numCols; i += boxWidth + 1) {
        for (let j = 1; j + boxHeight < numRows; j += boxHeight + 1) {
          const cells = [];
          for (let k = 0; k < effectiveSize; k++) {
            const row = j + (k % boxHeight | 0);
            const col = i + (k / boxHeight | 0);
            cells.push(geometry.cellIndex(row, col));
          }
          regions.push(cells);
        }
      }

      return regions;
    }, (geometry, size = null) => `${geometry.gridDimsStr}~${size ?? geometry.numValues}`);
  }

  static DisjointSets = class DisjointSets extends SudokuConstraintBase {
    static DESCRIPTION = (`
      No digit may appear in the same position in any two boxes.`);
    static CATEGORY = 'LayoutCheckbox';
    static REQUIRES_SUDOKU_GRID = true;
    static UNIQUENESS_KEY_FIELD = 'type';
    static VALIDATE_SHAPE_FN = (geometry) => geometry.isSquare();
  }

  static AntiKnight = class AntiKnight extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Cells which are a knight's move away cannot have the same value.`);
    static CATEGORY = 'LayoutCheckbox';
    static REQUIRES_SUDOKU_GRID = true;
    static UNIQUENESS_KEY_FIELD = 'type';

    static displayName() {
      return 'Anti-Knight';
    }
  }

  static Doppelganger = class Doppelganger extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Every region (row, column, box) contains 0 and all but one of the digits
      1-N.
      No two regions of the same type may miss the same digit.
      At each 0, the missing digits from each region differs.
      Only square grids with values 0-N are supported.`);
    static CATEGORY = 'LayoutCheckbox';
    static REQUIRES_SUDOKU_GRID = true;
    static UNIQUENESS_KEY_FIELD = 'type';
    static VALIDATE_SHAPE_FN = (geometry) =>
      geometry.isSquare()
      && geometry.valueOffset === -1
      && geometry.numValues === geometry.numRows + 1;

    getVarCellGroups(geometry) {
      const defaultSize = CellGeometry.defaultNumValues(
        geometry.numRows, geometry.numCols);
      const [boxHeight, boxWidth] = CellGeometry.boxDimsForSize(
        geometry.numRows, geometry.numCols, defaultSize);
      const boxCount = boxHeight ? boxHeight * boxWidth : 0;
      return [
        { prefix: 'DGZ', label: 'Doppelganger zero', count: 1, hidden: true },
        { prefix: 'DGR', label: 'Doppelganger row', count: geometry.numCols },
        { prefix: 'DGC', label: 'Doppelganger column', count: geometry.numRows },
        { prefix: 'DGB', label: 'Doppelganger box', count: boxCount, columns: boxWidth || 0 },
      ];
    }
  }

  static YinYang = class YinYang extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Adds a yin-yang shading layer over the grid: every cell is either
      shaded or unshaded, each shade forms a single orthogonally-connected
      region, and no 2x2 box is entirely one shade.
      The shading is the YY cell group, where the grid's two lowest values
      mean shaded and unshaded respectively.`);
    static CATEGORY = 'LayoutCheckbox';
    static UNIQUENESS_KEY_FIELD = 'type';
    static VALIDATE_SHAPE_FN = (geometry) =>
      geometry.gridType !== CellGeometry.YIN_YANG_GRID_TYPE
      && geometry.numValues >= 2;

    static displayName() {
      return 'Yin-Yang';
    }

    getVarCellGroups(geometry) {
      return [{
        prefix: 'YY',
        label: 'Yin-Yang',
        count: geometry.numGridCells,
        columns: geometry.numCols,
      }];
    }
  }

  static AntiKing = class AntiKing extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Cells which are a king's move away cannot have the same value.`);
    static CATEGORY = 'LayoutCheckbox';
    static REQUIRES_SUDOKU_GRID = true;
    static UNIQUENESS_KEY_FIELD = 'type';

    static displayName() {
      return 'Anti-King';
    }
  }

  static AntiTaxicab = class AntiTaxicab extends SudokuConstraintBase {
    static DESCRIPTION = (`
      A cell that contains a digit x can't have a taxicab distance of

      exactly x from another cell with the digit x.
      A taxicab distance from cell A to cell B is the minimum
      possible distance from cell A to cell B when traversed only through
      adjacent cells.`);
    static CATEGORY = 'Global';
    static UNIQUENESS_KEY_FIELD = 'type';
    static VALIDATE_SHAPE_FN = (geometry) => geometry.valueOffset === 0;

    static displayName() {
      return 'Anti-Taxicab';
    }

    static taxicabCells(row, col, dist, geometry) {
      const cells = [];
      const numRows = geometry.numRows;
      const numCols = geometry.numCols;

      for (let r = 0; r < numRows; r++) {
        const rDist = Math.abs(r - row);
        if (rDist > dist) continue;

        const cDist = dist - rDist;
        if (cDist === 0) {
          // rDist === dist >= 1, so this is a different cell.
          cells.push(geometry.cellIndex(r, col));
          continue;
        }
        if (col - cDist >= 0) {
          cells.push(geometry.cellIndex(r, col - cDist));
        }
        if (col + cDist < numCols) {
          cells.push(geometry.cellIndex(r, col + cDist));
        }
      }

      return cells;
    }
  }

  static AntiConsecutive = class AntiConsecutive extends SudokuConstraintBase {
    static DESCRIPTION = (`
      No adjacent cells can have consecutive values.`);
    static CATEGORY = 'Global';
    static UNIQUENESS_KEY_FIELD = 'type';

    static fnKey = memoize((numValues, valueOffset = 0) =>
      fnToBinaryKey(
        (a, b) => (a !== b + 1 && a !== b - 1),
        numValues, valueOffset)
    );

    static displayName() {
      return 'Anti-Consecutive';
    }
  }

  static GlobalEntropy = class GlobalEntropy extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Each 2x2 box in the grid has to contain a low digit (1, 2, 3),
      a middle digit (4, 5, 6) and a high digit (7, 8, 9).`);
    static CATEGORY = 'Global';
    static UNIQUENESS_KEY_FIELD = 'type';
    static VALIDATE_SHAPE_FN = (geometry) =>
      geometry.numValues === 9 && geometry.valueOffset === 0;
  }

  static GlobalMod = class GlobalMod extends SudokuConstraintBase {
    // NOTE: This is just called GlobalMod so it can be expanded to other
    //       moduli in backward-compatible way.
    static DESCRIPTION = (`
      Each 2x2 box in the grid has to contain a digit from (1, 4, 7),
      a digit from (2, 5, 8) and a digit from (3, 6, 9).`);
    static CATEGORY = 'Global';
    static UNIQUENESS_KEY_FIELD = 'type';
    static VALIDATE_SHAPE_FN = (geometry) => geometry.numValues === 9;

    static displayName() {
      return 'Global Mod 3';
    }
  }

  static FullRankTies = class FullRankTies extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Configures when ties are allowed for Full Rank ordering, where all rows
      and columns are ranked in order when read as numbers, with the forward
      and reverse directions considered separately.
      Note that "No ranks" affects the grid even when there are no
      FullRank clues present.`);
    static CATEGORY = 'OutsideClueOption';
    static REQUIRES_SUDOKU_GRID = true;
    static UNIQUENESS_KEY_FIELD = 'type';
    static VALIDATE_SHAPE_FN = (geometry) => geometry.isSquare();
    static ARGUMENT_CONFIG = {
      default: 'only-unclued',
      options: [
        { value: 'none', text: 'No ranks' },
        { value: 'only-unclued', text: 'Unclued ranks only' },
        { value: 'any', text: 'Any rank' },
      ],
    };

    constructor(ties) {
      super(ties);
      this.ties = ties;

      if (!this.constructor.ARGUMENT_CONFIG.options.map(o => o.value).includes(ties)) {
        throw new Error('Invalid FullRankTies: ' + ties);
      }
    }
  }

  static DutchFlatmates = class DutchFlatmates extends SudokuConstraintBase {
    static DESCRIPTION = (`
      All 5's in the grid must have a 1 directly above it or a 9 directly below
      it. It may have both, but it doesn't need both.
      Only supported for when the allowed values are 1-9.`);
    static CATEGORY = 'Global';
    static UNIQUENESS_KEY_FIELD = 'type';
    static VALIDATE_SHAPE_FN = (geometry) =>
      geometry.numValues === 9 && geometry.valueOffset === 0;
  }

  static Diagonal = class Diagonal extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Values along the diagonal must be unique.`);
    static CATEGORY = 'LayoutCheckbox';
    static REQUIRES_SUDOKU_GRID = true;
    static DISPLAY_CONFIG = { displayClass: 'Diagonal' };
    static ARGUMENT_CONFIG = {
      options: [
        { value: 1, text: '╱' },
        { value: -1, text: '╲' },
      ],
    };
    static UNIQUENESS_KEY_FIELD = 'direction';
    static VALIDATE_SHAPE_FN = (geometry) => geometry.isSquare();

    constructor(direction) {
      super(direction);
      this.direction = +direction;

      if (!this.constructor.ARGUMENT_CONFIG.options.map(o => o.value).includes(
        this.direction)) {
        throw new Error('Invalid Diagonal direction: ' + direction);
      }
    }
  }

  static WhiteDot = class WhiteDot extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Kropki white dot: values must be consecutive. Adjacent cells only.`);
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'Dot',
      color: 'white',
    };
    static VALIDATE_CELLS_FN = this._hasAdjacentCells;

    constructor(...cells) {
      super(...cells);
      this.cells = cells;
    }

    static fnKey = memoize((numValues, valueOffset = 0) =>
      fnToBinaryKey(
        (a, b) => a === b + 1 || a === b - 1,
        numValues, valueOffset)
    );

    static displayName() {
      return '○ ±1';
    }

    chipLabel() {
      if (this.cells.length === 2) {
        return `○ [${this.cells}]`;
      } else {
        return `○ (${this.cells.length} cells)`;
      }
    }

    adjacentPairs(geometry) {
      return this.constructor._adjacentCellPairs(this.cells, geometry);
    }
  }

  static BlackDot = class BlackDot extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Kropki black dot: one value must be double the other. Adjacent cells only.`);
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'Dot',
      color: 'black',
    };
    static VALIDATE_CELLS_FN = this._hasAdjacentCells;

    constructor(...cells) {
      super(...cells);
      this.cells = cells;
    }

    static displayName() {
      return '● ×÷2';
    }

    chipLabel() {
      if (this.cells.length === 2) {
        return `● [${this.cells}]`;
      } else {
        return `● (${this.cells.length} cells)`;
      }
    }

    static fnKey = memoize((numValues, valueOffset = 0) =>
      fnToBinaryKey(
        (a, b) => a === b * 2 || b === a * 2,
        numValues, valueOffset)
    );

    adjacentPairs(geometry) {
      return this.constructor._adjacentCellPairs(this.cells, geometry);
    }
  }

  static GreaterThan = class GreaterThan extends SudokuConstraintBase {
    static DESCRIPTION = (
      `A cell must be greater than any later adjacent cells.`);
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'GreaterThan',
    };

    static VALIDATE_CELLS_FN = this._hasAdjacentCells;

    constructor(...cells) {
      super(...cells);
      this.cells = cells;
    }

    static fnKey = memoize((numValues, valueOffset = 0) =>
      fnToBinaryKey((a, b) => a > b, numValues, valueOffset)
    );

    adjacentPairs(geometry) {
      return this.constructor._adjacentCellPairs(this.cells, geometry);
    }

    chipLabel() {
      if (this.cells.length === 2) {
        return `> [${this.cells}]`;
      } else {
        return `> (${this.cells.length} cells)`;
      }
    }

  }

  static X = class X extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Values must add to 10. Adjacent cells only.`);
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'Letter',
    };
    static VALIDATE_CELLS_FN = this._hasAdjacentCells;

    constructor(...cells) {
      super(...cells);
      this.cells = cells;
    }

    static displayName() {
      return 'X: 10Σ';
    }

    chipLabel() {
      if (this.cells.length === 2) {
        return `X [${this.cells}]`;
      } else {
        return `X (${this.cells.length} cells)`;
      }
    }

    adjacentPairs(geometry) {
      return this.constructor._adjacentCellPairs(this.cells, geometry);
    }
  }

  static ValueIndexing = class ValueIndexing extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Arrows point from a cell with digit X towards the same digit X,
      where the digit in the second cell on the line indicates how many cells
      away the digit X is on the line.`);
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'GenericLine',
      startMarker: LineOptions.SMALL_FULL_CIRCLE_MARKER,
      arrow: true,
      dashed: true,
    };
    static VALIDATE_CELLS_FN = (cells, geometry) => cells.length > 2;

    constructor(...cells) {
      super(...cells);
      this.cells = cells;
    }
  }


  static V = class V extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Values must add to 5. Adjacent cells only.`);
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'Letter',
    };
    static VALIDATE_CELLS_FN = this._hasAdjacentCells;

    constructor(...cells) {
      super(...cells);
      this.cells = cells;
    }

    static displayName() {
      return 'V: 5Σ';
    }

    chipLabel() {
      if (this.cells.length === 2) {
        return `V [${this.cells}]`;
      } else {
        return `V (${this.cells.length} cells)`;
      }
    }

    adjacentPairs(geometry) {
      return this.constructor._adjacentCellPairs(this.cells, geometry);
    }
  }

  static Arrow = class Arrow extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Values along the arrow must sum to the value in the circle.`);
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'GenericLine',
      startMarker: LineOptions.EMPTY_CIRCLE_MARKER,
      arrow: true
    };

    constructor(...cells) {
      super(...cells);
      this.cells = cells;
    }
  }

  static DoubleArrow = class DoubleArrow extends SudokuConstraintBase {
    static DESCRIPTION = (`
      The sum of the values along the line equal the sum of the values in the
      circles.`);
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'GenericLine',
      startMarker: LineOptions.EMPTY_CIRCLE_MARKER,
      endMarker: LineOptions.EMPTY_CIRCLE_MARKER
    };
    static VALIDATE_CELLS_FN = (cells, geometry) => cells.length > 2;

    constructor(...cells) {
      super(...cells);
      this.cells = cells;
    }
  }

  static PillArrow = class PillArrow extends SudokuConstraintBase {
    static DESCRIPTION = (`
      The sum of the values along the line equal the 2-digit or 3-digit
      number in the pill.
      Numbers in the pill are read from left to right, top to bottom.
      Pill cells must be adjacent or diagonal.`);
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'PillArrow',
    };
    static ARGUMENT_CONFIG = {
      options: [
        { value: 2, text: '2-digit' },
        { value: 3, text: '3-digit' },
      ],
    };
    static VALIDATE_CELLS_FN = (cells, geometry) => cells.length > 2;

    constructor(pillSize, ...cells) {
      super(pillSize, ...cells);
      this.pillSize = +pillSize;
      this.cells = cells;
    }

    chipLabel() {
      return `Pill Arrow (${this.pillSize}-digit)`;
    }
  }

  static Cage = class Cage extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Values must add up to the given sum. All values must be unique.`);
    static CATEGORY = 'LinesAndSets';
    static CELLS_EDITABLE = true;
    static DISPLAY_CONFIG = {
      displayClass: 'ShadedRegion',
      labelField: 'sum',
    };
    static ARGUMENT_CONFIG = {
      label: 'sum',
    };
    static VALIDATE_CELLS_FN = this._cellsAreValidCage;

    constructor(sum, ...cells) {
      super(sum, ...cells);
      this.cells = cells;
      this.sum = +sum;
      if (String(sum).trim() !== '' && !Number.isInteger(this.sum)) {
        throw Error('Cage sum must be an integer: ' + sum);
      }
    }

    chipLabel() {
      return `Cage (${this.sum})`;
    }
  }

  static RellikCage = class RellikCage extends SudokuConstraintBase {
    static DESCRIPTION = (
      `Any combination of one or more digits within the cage cannot sum to the given value.`);
    static CATEGORY = 'LinesAndSets';
    static CELLS_EDITABLE = true;
    static DISPLAY_CONFIG = {
      displayClass: 'ShadedRegion',
      labelField: 'displayLabel',
    };
    static ARGUMENT_CONFIG = {
      label: 'sum',
    };
    static VALIDATE_CELLS_FN = this._cellsAreValidCage;

    constructor(sum, ...cells) {
      super(sum, ...cells);
      this.cells = cells;
      this.sum = sum;
      this.displayLabel = `≠${sum}`;
    }

    chipLabel() {
      return `Rellik Cage (${this.displayLabel})`;
    }
  }

  static EqualityCage = class EqualityCage extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Cages much have an equal number of even and odd digits, and an equal
      number of low and high digits. If the digit range is odd, then the
      middle digit cannot be included in the cage. All digits must be unique.`);
    static CATEGORY = 'LinesAndSets';
    static CELLS_EDITABLE = true;
    static DISPLAY_CONFIG = {
      displayClass: 'ShadedRegion',
      pattern: ShadedRegionOptions.HORIZONTAL_LINE_PATTERN,
    };
    static VALIDATE_CELLS_FN = this._cellsAreValidCage;

    constructor(...cells) {
      super(...cells);
      this.cells = cells;
    }

    chipLabel() {
      return `Equality Cage`;
    }
  }

  static Sum = class Sum extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Values must add up to the given sum.
      Values don't need to be unique (use 'Cage' for uniqueness).`);
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'ShadedRegion',
      pattern: ShadedRegionOptions.CHECKERED_PATTERN,
      labelField: 'sum',
    };
    static ARGUMENT_CONFIG = {
      label: 'sum',
    };

    constructor(sum, ...cells) {
      super(sum, ...cells);
      // Cells may be [cell, coeff] pairs; bare cells have coefficient 1.
      // e.g. new Sum(0, 'R1C1', 'R1C2', ['VK1', -1])
      if (cells.some(Array.isArray)) {
        sum = `${sum}_=_${cells.map(c => Array.isArray(c) ? c[1] : 1).join('_')}`;
        cells = cells.map(c => Array.isArray(c) ? c[0] : c);
      }
      this.cells = cells;

      const parts = String(sum).split('_');
      this.sum = +parts[0];
      if (parts[0].trim() === '' || !Number.isInteger(this.sum)) {
        throw Error('Sum must be an integer: ' + parts[0]);
      }

      if (parts.length > 1 && parts[1] === '=') {
        this.coeffs = parts.slice(2).map(Number);
        for (const c of this.coeffs) {
          if (!Number.isInteger(c) || Math.abs(c) > 100) {
            throw Error('Coefficients must be integers between -100 and 100: ' + c);
          }
        }
        if (this.coeffs.length !== cells.length) {
          throw Error(
            `Coefficient count (${this.coeffs.length}) must match ` +
            `cell count (${cells.length})`);
        }
      } else {
        this.coeffs = null;
      }
    }

    static serialize(constraints) {
      return constraints.map(c => this._argsToString(
        c.coeffs ? `${c.sum}_=_${c.coeffs.join('_')}` : `${c.sum}`,
        ...c.cells)).join('');
    }

    chipLabel() {
      if (this.coeffs) {
        return `Sum (${this.sum}) [${this.coeffs.join(', ')}]`;
      }
      return `Sum (${this.sum})`;
    }
  }

  static Product = class Product extends SudokuConstraintBase {
    static DESCRIPTION = (
      "Values must multiply up to the given product. Values don't need to be unique.");
    static CATEGORY = 'LinesAndSets';
    static CELLS_EDITABLE = true;
    static DISPLAY_CONFIG = {
      displayClass: 'ShadedRegion',
      pattern: ShadedRegionOptions.SQUARE_PATTERN,
      labelField: 'product',
    };
    static ARGUMENT_CONFIG = {
      label: 'product',
    };

    constructor(product, ...cells) {
      const target = String(product).trim();
      if (!/^\d+$/.test(target) ||
        (typeof product === 'number' && !Number.isSafeInteger(product))) {
        throw Error('Product must be a non-negative integer: ' + product);
      }
      const normalized = String(BigInt(target));
      super(normalized, ...cells);
      this.cells = cells;
      this.product = normalized;
    }

    chipLabel() {
      return 'Product (' + this.product + ')';
    }
  }

  static LittleKiller = class LittleKiller extends OutsideConstraintBase {
    static DESCRIPTION = (`
      Values along diagonal must add to the given sum. Values may repeat.`);
    static CATEGORY = 'OutsideClue';
    static DISPLAY_CONFIG = {
      displayClass: 'OutsideClue',
      clueTemplate: '$CLUE',
    };
    static CLUE_TYPE = OutsideConstraintBase.CLUE_TYPE_DIAGONAL;
    static ZERO_VALUE_OK = true;

    chipLabel() {
      return `Little Killer (${this.value})`;
    }

    static cellMap = memoize(
      (geometry) => {
        let map = {};
        const numRows = geometry.numRows;
        const numCols = geometry.numCols;

        const seen = new Set();

        const addLittleKiller = (row, col, dr, dc) => {
          let cells = [];
          for (; row >= 0 && col >= 0 && col < numCols && row < numRows;
            row += dr, col += dc) {
            cells.push(geometry.makeCellId(row, col));
          }
          if (cells.length <= 1) return;
          const sorted = [...cells].sort().join(',');
          if (seen.has(sorted)) return;

          seen.add(sorted);
          map[cells[0]] = cells;
        };

        // Left side.
        for (let row = 0; row < numRows - 1; row++) addLittleKiller(row, 0, 1, 1);
        // Right side.
        for (let row = 1; row < numRows - 1; row++) addLittleKiller(row, numCols - 1, -1, -1);
        // Top side.
        for (let col = 1; col < numCols; col++) addLittleKiller(0, col, 1, -1);
        // Bottom side.
        for (let col = 1; col < numCols - 1; col++) addLittleKiller(numRows - 1, col, -1, 1);

        return map;
      },
      (geometry) => geometry.gridDimsStr);
  }

  static XSum = class XSum extends OutsideConstraintBase {
    static DESCRIPTION = (`
      The sum of the first X numbers must add up to the given sum.
      X is the number in the first cell in the direction of the row or
      column.`);
    static CATEGORY = 'OutsideClue';
    static DISPLAY_CONFIG = {
      displayClass: 'OutsideClue',
      clueTemplate: '⟨$CLUE⟩',
    };
    static CLUE_TYPE = OutsideConstraintBase.CLUE_TYPE_DOUBLE_LINE;

    static displayName() {
      return 'X-Sum';
    }
  }

  static Sandwich = class Sandwich extends OutsideConstraintBase {
    static DESCRIPTION = (`
      Values between the 1 and the 9 in the row or column must add to the
      given sum. Clues can only be applied to the top or the left of the
      grid.`);
    static CATEGORY = 'OutsideClue';
    static DISPLAY_CONFIG = {
      displayClass: 'OutsideClue',
      clueTemplate: '$CLUE',
    };
    static CLUE_TYPE = OutsideConstraintBase.CLUE_TYPE_SINGLE_LINE;
    static ZERO_VALUE_OK = true;

    chipLabel() {
      return `Sandwich [${this.id} ${this.value}]`;
    }
  }

  static Lunchbox = class Lunchbox extends SudokuConstraintBase {
    static DESCRIPTION = (`
      The numbers sandwiched between the smallest number and the largest
      number of the lunchbox adds up to the given sum. Numbers must be
      distinct.`);
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'ShadedRegion',
      lineConfig: { color: 'rgba(100, 100, 100, 0.2)' },
      labelField: 'sum',
    };
    static ARGUMENT_CONFIG = {
      label: 'sum',
      default: 0,
    };

    constructor(sum, ...cells) {
      super(sum, ...cells);
      this.cells = cells;
      this.sum = sum;
    }

    chipLabel() {
      return `Lunchbox (${this.sum})`;
    }
  }

  static Skyscraper = class Skyscraper extends OutsideConstraintBase {
    static DESCRIPTION = (`
      Digits in the grid represent skyscrapers of that height.
      Higher skyscrapers obscure smaller ones.
      Clues outside the grid show the number of visible skyscrapers in that
      row / column from the clue's direction of view. 0-valued cells do not
      count as skyscrapers.`);
    static CATEGORY = 'OutsideClue';
    static DISPLAY_CONFIG = {
      displayClass: 'OutsideClue',
      clueTemplate: '[$CLUE]',
    };
    static CLUE_TYPE = OutsideConstraintBase.CLUE_TYPE_DOUBLE_LINE;
  }

  static HiddenSkyscraper = class HiddenSkyscraper extends OutsideConstraintBase {
    static DESCRIPTION = (`
      Digits in the grid represent skyscrapers of that height.
      Higher skyscrapers obscure smaller ones.
      Clues outside the grid show the first hidden skyscraper in that
      row/column from the clue's direction of view.`);
    static CATEGORY = 'OutsideClue';
    static DISPLAY_CONFIG = {
      displayClass: 'OutsideClue',
      clueTemplate: '|$CLUE|',
    };
    static CLUE_TYPE = OutsideConstraintBase.CLUE_TYPE_DOUBLE_LINE;
    static ZERO_VALUE_OK = true;
  }

  static NumberedRoom = class NumberedRoom extends OutsideConstraintBase {
    static DESCRIPTION = (`
      Clues outside the grid indicate the digit which has to be placed in
      the Nth cell in the corresponding direction, where N is the digit
      placed in the first cell in that direction.`);
    static CATEGORY = 'OutsideClue';
    static DISPLAY_CONFIG = {
      displayClass: 'OutsideClue',
      clueTemplate: ':$CLUE:',
    };
    static CLUE_TYPE = OutsideConstraintBase.CLUE_TYPE_DOUBLE_LINE;
    static ZERO_VALUE_OK = true;
  }

  static FullRank = class FullRank extends OutsideConstraintBase {
    static DESCRIPTION = (`
      Considering all rows and columns as numbers read from the direction
      of the clue and ranked from lowest (1) to highest, a clue represents
      where in the ranking that row/column lies. For tie handling, use the
      "Full Rank Ties" option in the "Outside clues" panel.`);
    static CATEGORY = 'OutsideClue';
    static DISPLAY_CONFIG = {
      displayClass: 'OutsideClue',
      clueTemplate: '#$CLUE',
    };
    static CLUE_TYPE = OutsideConstraintBase.CLUE_TYPE_DOUBLE_LINE;
    static VALIDATE_SHAPE_FN = (geometry) => geometry.isSquare();
  }

  static AllDifferent = class AllDifferent extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Values must be unique.`);
    static CATEGORY = 'LinesAndSets';
    static CELLS_EDITABLE = true;
    static DISPLAY_CONFIG = {
      displayClass: 'BorderedRegion',
      inset: 1.5,
    };

    constructor(...cells) {
      super(...cells);
      this.cells = cells;
    }
  }

  static ContainAtLeast = class ContainAtLeast extends SudokuConstraintBase {
    static DESCRIPTION = (`
      The comma-separated values must be present in the selected squares.
      If value is must be contained at least as many times as is
      repeated in the list.`);
    static CATEGORY = 'LinesAndSets';
    static CELLS_EDITABLE = true;
    static DISPLAY_CONFIG = {
      displayClass: 'ShadedRegion',
      pattern: ShadedRegionOptions.DIAGONAL_PATTERN,
      labelField: 'valueStr',
    };
    static ARGUMENT_CONFIG = {
      label: 'values',
    };

    constructor(values, ...cells) {
      super(values, ...cells);
      this.cells = cells;
      this.values = valueListArg(this.constructor.name, values);
      this.valueStr = this.values.replace(/_/g, ',');
    }

    _compactValueStr() {
      const counts = new Map();
      for (const v of this.values.split('_')) {
        counts.set(v, (counts.get(v) || 0) + 1);
      }
      return [...counts].map(
        ([v, count]) => count > 1 ? `${count}×${v}` : v).join(' ');
    }

    chipLabel() {
      return `ContainAtLeast (${this._compactValueStr()})`;
    }
  }

  static ContainExact = class ContainExact extends SudokuConstraint.ContainAtLeast {
    static DESCRIPTION = (`
      The comma-separated values must be present in the selected squares.
      If value is must be contained exactly as many times as is
      repeated in the list.`);

    chipLabel() {
      return `ContainExact (${this._compactValueStr()})`;
    }
  };

  static LookAndSay = class LookAndSay extends SudokuConstraintBase {
    static DESCRIPTION = (`
      The clue is read as (count, value) pairs: a clue of 23 means the
      cells contain exactly two 3s, and 1223 means exactly one 2 and
      exactly two 3s. A count of zero means the value must not appear.
      Values not named by the clue are unrestricted.`);
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'ShadedRegion',
      pattern: ShadedRegionOptions.DIAGONAL_PATTERN,
      labelField: 'clue',
    };
    static ARGUMENT_CONFIG = {
      label: 'clue',
    };

    constructor(clue, ...cells) {
      super(clue, ...cells);
      this.cells = cells;
      this.clue = String(clue);
      if (!/^(\d\d)+$/.test(this.clue)) {
        throw Error(
          'Look-and-say clue must be (count, value) digit pairs: ' + clue);
      }
    }

    chipLabel() {
      return `Look and Say (${this.clue})`;
    }
  };

  static ConnectedValues = class ConnectedValues extends SudokuConstraintBase {
    static DESCRIPTION = (`
      The cells of the given cell group which contain any of the
      values must form a single orthogonally-connected region.
      An optional size requires the region to contain exactly that
      many cells.`);
    static CATEGORY = 'CellGroup';

    // Values may be a number, a flat array, or the serialized '1_2' string.
    constructor(groupPrefix, values, size) {
      super(groupPrefix, values, size);
      this.groupPrefix = groupPrefix || '';
      this.values = valueListArg(this.constructor.name, values);
      this.size = size == null || size === '' ? null : +size;
      if (this.size !== null &&
        !(Number.isInteger(this.size) && this.size > 0)) {
        throw Error('ConnectedValues size must be a positive integer: ' + size);
      }
    }

    static serialize(constraints) {
      return constraints.map(
        c => c.size === null ?
          this._argsToString(c.groupPrefix, c.values) :
          this._argsToString(c.groupPrefix, c.values, c.size)).join('');
    }

    getCells(geometry) {
      const cells = this.groupPrefix
        ? geometry.varCellsForGroup(this.groupPrefix) || []
        : Array.from({ length: geometry.numGridCells }, (_, i) => i);
      return cells.map(c => geometry.makeCellIdFromIndex(c));
    }

    requiredVarCellPrefixes() {
      return this.groupPrefix ? [this.groupPrefix] : [];
    }

    chipLabel() {
      const group = this.groupPrefix ?
        CellGeometry.displayCellId(this.groupPrefix) : 'grid';
      const size = this.size === null ? '' : `, size ${this.size}`;
      const values = this.values.replace(/_/g, ',');
      return `${this.constructor.displayName()} (${group}: ${values}${size})`;
    }
  };

  static SameValues = class SameValues extends SudokuConstraintBase {
    static DESCRIPTION = (`
      The cells are taken as a series of sets of the same size.
      Each set must contain the same values, including counts if values are
      repeated.`);
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'BorderedRegion',
      fillOpacity: 0.04,
      inset: 2,
      splitFn: (constraint) => constraint.splitCells(),
    };
    static ARGUMENT_CONFIG = {
      label: 'num sets',
      options: (cells) => {
        const options = [];
        for (let i = cells.length; i >= 2; i--) {
          if (cells.length % i === 0) {
            options.push({ text: `${i} sets`, value: i });
          }
        }
        return options;
      },
    };

    constructor(numSets, ...cells) {
      super(numSets, ...cells);
      this.cells = cells;
      this.numSets = numSets;
    }

    static displayName() {
      return 'Same Value Sets';
    }

    chipLabel() {
      return `Same Value Sets (${this.numSets} sets)`;
    }

    splitCells() {
      const setSize = this.cells.length / this.numSets;
      if (!Number.isInteger(setSize)) {
        throw new Error('Number of cells must be a multiple of the number of sets');
      }
      const sets = [];
      for (let i = 0; i < this.numSets; i++) {
        sets.push(this.cells.slice(i * setSize, (i + 1) * setSize));
      }
      return sets;
    }

    static fnKey = memoize((numValues, valueOffset = 0) => {
      return fnToBinaryKey((a, b) => a === b, numValues, valueOffset);
    });
  }

  static EqualSum = class EqualSum extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Each segment of cells must have the same sum.`);
    static CATEGORY = 'LinesAndSets';
    static MULTI_SEGMENT = true;
    static DISPLAY_CONFIG = {
      displayClass: 'BorderedRegion',
      fillOpacity: 0.1,
      inset: 2,
      pattern: ShadedRegionOptions.CHECKERED_PATTERN,
      splitFn: (constraint) => constraint.segments,
    };
    // Allow any non-empty segment (segments may be single cells).
    static VALIDATE_CELLS_FN = (cells, geometry) => cells.length > 0;

    constructor(...segments) {
      super(...segments);
      this.segments = segments;
    }

    // The serialized form is a flat token list with separators between segments;
    // the instance only deals with arrays.
    static *makeFromArgs(args, geometry) {
      yield new this(...splitSegments(args));
    }

    static serialize(constraints) {
      return constraints.map(
        c => this._argsToString(...joinSegments(c.segments))).join('');
    }

    makeShifted(shiftFn) {
      return new this.constructor(...this.segments.map(s => s.map(shiftFn)));
    }

    chipLabel() {
      return `Equal Sum (${this.segments.length} segments)`;
    }

    getCells(geometry) {
      return this.segments.flat();
    }
  }

  static Quad = class Quad extends SudokuConstraintBase {
    static DESCRIPTION = (`
      All the given values must be present in the surrounding 2x2 square.
      Select a 2x2 square to enable.`);
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'Quad',
    };
    static ARGUMENT_CONFIG = {
      label: 'values',
    };
    static VALIDATE_CELLS_FN = this._cellsAre2x2Square;
    static UNIQUENESS_KEY_FIELD = 'topLeftCell';

    constructor(topLeftCell, ...values) {
      super(topLeftCell, ...values);
      this.topLeftCell = topLeftCell;
      this.values = values;
    }

    makeShifted(shiftFn) {
      return new this.constructor(shiftFn(this.topLeftCell), ...this.values);
    }

    chipLabel() {
      return `Quad (${this.values.join(',')})`;
    }

    static cells(topLeftCell, geometry = GEOMETRY_MAX) {
      const graph = geometry.cellGraph();
      const { cellIndex } = geometry.parseCellId(topLeftCell);
      const topRight = graph.adjacent(cellIndex, CellGraph.RIGHT);
      const bottomLeft = graph.adjacent(cellIndex, CellGraph.DOWN);
      const bottomRightFromTop = topRight === null
        ? null : graph.adjacent(topRight, CellGraph.DOWN);
      const bottomRightFromLeft = bottomLeft === null
        ? null : graph.adjacent(bottomLeft, CellGraph.RIGHT);

      if (topRight === null || bottomLeft === null ||
        bottomRightFromTop === null ||
        bottomRightFromTop !== bottomRightFromLeft) {
        throw new Error('Invalid 2x2 square starting at cell ID: ' + topLeftCell);
      }

      return [
        cellIndex,
        topRight,
        bottomLeft,
        bottomRightFromTop,
      ].map(c => geometry.makeCellIdFromIndex(c));
    }

    getCells(geometry) {
      return this.constructor.cells(this.topLeftCell, geometry);
    }
  }

  static Binary = class Binary extends SudokuConstraintBase {
    static DESCRIPTION = (
      "Legacy: Applies a custom binary relationship between consecutive pairs of cells.");
    static CATEGORY = null;
    static DISPLAY_CONFIG = null;

    static *makeFromArgs(args, geometry) {
      const [key, ...rest] = args;
      // Convert base64url encoding by swapping - and _
      const convertedKey = key.replace(/[-_]/g, c => c === '-' ? '_' : '-');
      yield* SudokuConstraint.Pair.makeFromArgs([convertedKey, ...rest], geometry);
    }
  }

  static BinaryX = class BinaryX extends SudokuConstraint.Binary {
    static DESCRIPTION = (
      "Legacy: Applies a custom binary relationship between all pairs of the given cells.");
    static CATEGORY = null;
    static DISPLAY_CONFIG = null;

    static *makeFromArgs(args, geometry) {
      const [key, ...rest] = args;
      // Convert base64url encoding by swapping - and _
      const convertedKey = key.replace(/[-_]/g, c => c === '-' ? '_' : '-');
      yield* SudokuConstraint.PairX.makeFromArgs([convertedKey, ...rest], geometry);
    }
  }

  // Pair uses the correct Base64Codec encoding.
  static Pair = class Pair extends SudokuConstraintBase {
    static DESCRIPTION = (
      "Applies a custom binary relationship between consecutive pairs of cells.");
    static CATEGORY = 'Pairwise';
    static CHIP_ACTION = { icon: 'img/publish-48.png', title: 'Load into panel' };
    static DISPLAY_CONFIG = {
      displayClass: 'CustomLine',
      nodeMarker: LineOptions.SMALL_EMPTY_CIRCLE_MARKER,
    };
    static ARGUMENT_CONFIG = {
      numArgs: 2,
    };

    constructor(key, name, ...cells) {
      super(key, name, ...cells);
      this.key = key;
      this.name = name;
      this.cells = cells;
    }

    displayKey() {
      return this.key;
    }

    groupId() {
      return `${this.type}-${this.key}`;
    }

    chipLabel() {
      let label = 'Pairwise';
      if (this.name) label += ` "${this.name}"`;
      return label;
    }

    static serialize(constraints) {
      return serializeNamedCellGroups(
        constraints,
        c => c.key,
        name => this.uriEncodeArg(name),
        (key, items) => this._argsToString(key, ...items));
    }

    static *makeFromArgs(args, geometry) {
      const [key, ...items] = args;

      for (const group of parseNamedCellGroups(items, this.uriDecodeArg)) {
        yield new this(key, group.name, ...group.cells);
      }
    }

    // numValues may also be a CellGeometry or Shape constraint, which then
    // supplies both the value count and the default valueOffset.
    static fnToKey(fn, numValues, valueOffset) {
      const range = resolveValueRange(numValues, valueOffset);
      return fnToBinaryKey(fn, range.numValues, range.valueOffset);
    }

    static displayName() {
      return 'Pairwise: Consecutive pairs';
    }
  }

  // PairX applies the constraint to all pairs of cells.
  static PairX = class PairX extends SudokuConstraint.Pair {
    static DESCRIPTION = (
      "Applies a custom binary relationship between all pairs of the given cells.");
    static DISPLAY_CONFIG = {
      displayClass: 'CustomLine',
      nodeMarker: LineOptions.SMALL_FULL_CIRCLE_MARKER,
    };

    static fnToKey(fn, numValues, valueOffset) {
      // Make the function symmetric.
      const range = resolveValueRange(numValues, valueOffset);
      return fnToBinaryKey(
        (a, b) => fn(a, b) && fn(b, a),
        range.numValues, range.valueOffset);
    }

    chipLabel() {
      let label = 'Pairwise*';
      if (this.name) label += ` "${this.name}"`;
      return label;
    }

    static displayName() {
      return 'Pairwise: All pairs';
    }
  }

  static Indexing = class Indexing extends SudokuConstraintBase {
    static DESCRIPTION = (`
      Column indexing: For a cell in column C, the value (V) of the cell
      tells where the value C is placed in that row. Specifically, if the
      cell has coordinates (R, C) and value V, then cell (R, V) has the
      value C.Row indexing is the same, but for rows.`);
    static CATEGORY = 'LinesAndSets';
    static REQUIRES_SUDOKU_GRID = true;
    static DISPLAY_CONFIG = {
      displayClass: 'Indexing',
    };
    static VALIDATE_CELLS_FN = (cells, geometry) => cells.length > 0;

    static ROW_INDEXING = 'R';
    static COL_INDEXING = 'C';
    static ARGUMENT_CONFIG = {
      options: [
        { value: this.COL_INDEXING, text: 'Column' },
        { value: this.ROW_INDEXING, text: 'Row' },
      ],
    }

    constructor(indexType, ...cells) {
      super(indexType, ...cells);
      this.indexType = indexType;
      this.cells = cells;
    }

    chipLabel() {
      return `${this.indexTypeStr()} Indexing`;
    }

    indexTypeStr() {
      const option = this.constructor.ARGUMENT_CONFIG.options.find(
        opt => opt.value === this.indexType);
      return option ? option.text : 'Unknown';
    }
  }

  static CountingCircles = class CountingCircles extends SudokuConstraintBase {
    static DESCRIPTION = (`
      The value in a circles counts the number of circles with the same
      value. Each set of circles is independent.`);
    static CATEGORY = 'LinesAndSets';
    static CELLS_EDITABLE = true;
    static DISPLAY_CONFIG = {
      displayClass: 'CountingCircles',
    };

    constructor(...cells) {
      super(...cells);
      this.cells = cells;
    }

    chipLabel() {
      return `Counting Circles (${this.cells.length})`;
    }
  }

  static CountDistinct = class CountDistinct extends SudokuConstraintBase {
    static DESCRIPTION = (`
      The value in the first (control) cell counts the number of distinct
      values among the remaining cells.`);
    static CATEGORY = 'LinesAndSets';
    static DISPLAY_CONFIG = {
      displayClass: 'BorderedRegion',
      inset: 1.5,
      markFirstCell: true,
    };

    constructor(controlCell, ...cells) {
      super(controlCell, ...cells);
      this.controlCell = controlCell;
      this.cells = [controlCell, ...cells];
    }

    chipLabel() {
      return `CountDistinct (${this.cells.length - 1} cells)`;
    }
  }

  static Given = class Given extends SudokuConstraintBase {
    static DESCRIPTION = (
      "Constrains the initial values for the given cell.");
    static CATEGORY = 'GivenCandidates';
    static DISPLAY_CONFIG = { displayClass: 'Givens' };
    static UNIQUENESS_KEY_FIELD = 'cell';

    constructor(cell, ...values) {
      super(cell, ...values);
      this.cell = cell;
      this.values = values;
    }

    static *makeFromArgs(args, geometry) {
      for (const valueId of args) {
        const { cellId, values } = geometry.parseValueId(valueId);
        yield new this(cellId, ...values);
      }
    }

    static mergeConstraints(existing, incoming) {
      const intersected = existing.values.filter(
        v => incoming.values.includes(v));
      return new this(existing.cell, ...intersected);
    }

    static serialize(constraints) {
      const args = constraints.map(
        c => [c.cell, ...c.values].join('_'));
      return this._argsToString(...args);
    }

    chipLabel() {
      let valueStr = this.values.join(',');
      if (this.values.length !== 1) valueStr = `[${valueStr}]`;
      const displayCell = CellGeometry.displayCellId(this.cell);
      return `${displayCell}: ${valueStr}`;
    }

    makeShifted(shiftFn) {
      return new this.constructor(shiftFn(this.cell), ...this.values);
    }

    getCells(geometry) {
      return [this.cell];
    }
  }

  static SearchPriority = class SearchPriority extends SudokuConstraintBase {
    static DESCRIPTION = (
      "Assigns a priority level to cells for solving order.");
    static ARGUMENT_CONFIG = {
      numArgs: 1,
    }
    constructor(priority, ...cells) {
      super(priority, ...cells);
      this.cells = cells;
      this.priority = priority;
    }
  }

  static Var = class Var extends SudokuConstraintBase {
    static DESCRIPTION = (
      "Adds variables to use as extra cells outside the grid. " +
      "Size is a cell count, or rowsxcolumns dimensions (e.g. 9x9).");
    static CATEGORY = 'Shape';
    static UNIQUENESS_KEY_FIELD = 'prefix';

    constructor(prefix, label, size) {
      super(prefix, label, size);
      if (!/^[A-Z]+$/.test(prefix)) {
        throw new Error(
          `Var prefix must be upper-case letters A-Z, got: ${prefix}`);
      }
      this.prefix = prefix;
      this.label = label || '';
      // Size is a cell count or 'RxC' dimensions; anything else means 1.
      const m = /^(?:([1-9]\d*)x)?([1-9]\d*)$/.exec(size);
      this.count = m ? (+m[1] || 1) * +m[2] : 1;
      this.columns = m?.[1] ? +m[2] : 0;
      if (this.columns > CellGeometry.MAX_GRID_SIZE) {
        throw new Error(
          `Var columns must be at most ${CellGeometry.MAX_GRID_SIZE}, got: ${this.columns}`);
      }
    }

    // The member cell ids, in order.
    cells() {
      return Array.from({ length: this.count }, (_, i) => this.cell(i + 1));
    }

    // The nth member cell id (1-based): 'V{prefix}{n}', or the bare
    // 'V{prefix}' for a single-cell group. cell(row, col) addresses the
    // declared dimensions instead.
    cell(n, col) {
      if (col !== undefined) {
        if (!this.columns || col < 1 || col > this.columns) {
          throw new Error(`Var ${this.prefix} has no cell (${n}, ${col})`);
        }
        n = (n - 1) * this.columns + col;
      }
      return this.count === 1 ? 'V' + this.prefix : `V${this.prefix}${n}`;
    }

    static *makeFromArgs(args, geometry) {
      const [prefix, encodedLabel, size] = args;
      yield new this(prefix, this.uriDecodeArg(encodedLabel || ''), size);
    }

    static serialize(constraints) {
      return constraints.map(c => {
        // Omit trailing default args.
        const args = [c.prefix, this.uriEncodeArg(c.label), c._sizeString()];
        if (args.at(-1) === '1') args.pop();
        if (args.at(-1) === '') args.pop();
        return this._argsToString(...args);
      }).join('');
    }

    _sizeString() {
      return this.columns
        ? `${this.count / this.columns}x${this.columns}` : `${this.count}`;
    }

    getCells(geometry) {
      return (geometry.varCellsForGroup('V' + this.prefix) || []).map(
        c => geometry.makeCellIdFromIndex(c));
    }

    getVarCellGroups(geometry) {
      return [{
        prefix: 'V' + this.prefix, label: this.label,
        count: this.count, columns: this.columns
      }];
    }

    chipLabel() {
      const size = this._sizeString();
      const sizeStr = size === '1' ? '' : `[${size}]`;
      return `Extra Cells: ${CellGeometry.displayCellId('V' + this.prefix)}${sizeStr}`;
    }
  }
}

export class UserScriptExecutor {
  constructor() {
    this._nextId = 1;
    this._pending = new Map();
    this._initWorker();
  }

  _initWorker() {
    this._worker = new Worker('js/user_script_worker.js' + self.VERSION_PARAM);
    this._readyPromise = new Promise((resolve, reject) => {
      this._resolveReady = resolve;
      this._rejectReady = reject;
    });

    this._worker.onmessage = (e) => {
      const { type, id, result, error } = e.data;

      if (type === 'ready') {
        this._resolveReady();
        return;
      }

      if (type === 'initError') {
        this._rejectReady(new Error(error));
        return;
      }

      const p = this._pending.get(id);
      if (!p) return;

      // Handle streaming messages (don't remove from pending).
      if (type === 'log') {
        p.onLog?.(e.data.segments);
        return;
      }
      if (type === 'status') {
        p.onStatus?.(e.data.segments);
        return;
      }

      // Final result - remove from pending.
      this._pending.delete(id);
      clearTimeout(p.timer);
      if (error) {
        const err = new Error(error);
        if (e.data.helpUrl) err.helpUrl = e.data.helpUrl;
        if (e.data.helpText) err.helpText = e.data.helpText;
        p.reject(err);
      } else {
        p.resolve(result);
      }
    };
  }

  _resetTimer(id, ms) {
    const p = this._pending.get(id);
    if (!p) return;

    clearTimeout(p.timer);
    if (!Number.isFinite(ms)) {
      p.timer = null;
      return;
    }
    p.timer = setTimeout(() => {
      if (this._pending.has(id)) {
        this._pending.delete(id);
        p.reject(new Error('Execution timed out.'));
        this._restartWorker();
      }
    }, ms);
  }

  _restartWorker(reason = 'Execution aborted') {
    this._worker.terminate();
    for (const p of this._pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
    }
    this._pending.clear();
    this._initWorker();
  }

  async _call(type, payload, timeoutMs, callbacks = {}) {
    await this._readyPromise;

    return new Promise((resolve, reject) => {
      const id = this._nextId++;
      this._pending.set(id, {
        resolve,
        reject,
        timer: null,
        onLog: callbacks.onLog,
        onStatus: callbacks.onStatus,
      });
      this._resetTimer(id, self.USER_SCRIPT_TIMEOUT || timeoutMs);
      this._worker.postMessage({ id, type, payload: { ...payload, id } });
    });
  }

  compilePairwise(type, fnStr, numValues, valueOffset) {
    return this._call('compilePairwise', { type, fnStr, numValues, valueOffset }, 1000);
  }

  compileStateMachine(spec, numValues, numCells, isUnified, valueOffset, multiSegment) {
    return this._call('compileStateMachine', { spec, numValues, numCells, isUnified, valueOffset, multiSegment }, 3000);
  }

  convertUnifiedToSplit(code) {
    return this._call('convertUnifiedToSplit', { code }, 100);
  }

  runSandboxCode(code, callbacks, currentConstraintStr) {
    return this._call(
      'runSandboxCode',
      { code, currentConstraintStr },
      null,
      callbacks);
  }

  abort() {
    // Abort all pending sandbox executions by restarting the worker.
    this._restartWorker();
  }
}

// Resolve a value-range argument that may be a numValues count or a
// CellGeometry / Shape constraint. A geometry supplies both the count and the
// default valueOffset (an explicit valueOffset argument still wins).
export const resolveValueRange = (numValuesOrGeometry, valueOffset) => {
  if (typeof numValuesOrGeometry === 'number') {
    return { numValues: numValuesOrGeometry, valueOffset: valueOffset ?? 0 };
  }
  const geometry = typeof numValuesOrGeometry?.numValues === 'number'
    ? numValuesOrGeometry
    : CellGeometry.fromShapeSpec(numValuesOrGeometry?.shapeSpec);
  return {
    numValues: geometry.numValues,
    valueOffset: valueOffset ?? geometry.valueOffset,
  };
};

export const fnToBinaryKey = (fn, numValues, valueOffset = 0) => {
  const NUM_BITS = 6;
  const array = [];

  let v = 0;
  let vIndex = 0;
  for (let i = 1; i <= numValues; i++) {
    for (let j = 1; j <= numValues; j++) {
      v |= (!!fn(i + valueOffset, j + valueOffset)) << vIndex;
      if (++vIndex === NUM_BITS) {
        array.push(v);
        vIndex = 0;
        v = 0;
      }
    }
  }
  array.push(v);

  // Trim trailing zeros.
  while (array.length && !array[array.length - 1]) array.pop();

  return Base64Codec.encode6BitArray(array);
};

export const binaryKeyToFnString = (key, numValues, valueOffset = 0) => {
  const NUM_BITS = 6;
  const array = Base64Codec.decodeTo6BitArray(key);
  const lookup = {};

  let keyIndex = 0;
  let vIndex = 0;
  for (let i = 1; i <= numValues; i++) {
    for (let j = 1; j <= numValues; j++) {
      if (array[keyIndex] & 1) {
        (lookup[i + valueOffset] ||= []).push(j + valueOffset);
      }
      array[keyIndex] >>= 1;
      if (++vIndex === NUM_BITS) {
        vIndex = 0;
        keyIndex++;
      }
    }
  }

  // Format as a JavaScript lookup expression.
  const entries = Object.entries(lookup)
    .map(([a, bs]) => `${a}:[${bs.join(',')}]`)
    .join(',');
  return `({${entries}})[a]?.includes(b)`;
};

export const encodedNFAToJsSpec = (encodedNFA, valueOffset = 0, numValues) => {
  const nfa = NFASerializer.deserialize(encodedNFA);
  return nfaToJavascriptSpec(nfa, valueOffset, numValues);
};

function* parseNamedCellGroups(items, decodeName) {
  let currentName = '';
  let currentCells = [];

  const flush = () => {
    if (!currentCells.length) return null;
    const group = { name: currentName, cells: currentCells };
    currentCells = [];
    return group;
  };

  for (const item of items) {
    if (!item.length) {
      const group = flush();
      if (group) yield group;
      continue;
    }

    if (item[0] === '_') {
      const group = flush();
      if (group) yield group;
      currentName = decodeName(item.substring(1));
      continue;
    }

    currentCells.push(item);
  }

  const group = flush();
  if (group) yield group;
}

// Token separating segments in a flat cell list.
const SEGMENT_SEPARATOR = '-';

// The exact inverse of joinSegments: empty segments are preserved.
const splitSegments = (items) => {
  if (!items.length) return [];
  const segments = [[]];
  for (const item of items) {
    if (item === SEGMENT_SEPARATOR) {
      segments.push([]);
    } else {
      segments[segments.length - 1].push(item);
    }
  }
  return segments;
};

const joinSegments = (segments) => {
  const items = [];
  segments.forEach((segment, i) => {
    if (i > 0) items.push(SEGMENT_SEPARATOR);
    items.push(...segment);
  });
  return items;
};

const serializeNamedCellGroups = (constraints, keyOf, encodeName, argsForGroup) => {
  const parts = [];
  const sorted = [...constraints].sort(
    (a, b) => keyOf(a).localeCompare(keyOf(b)) || a.name.localeCompare(b.name));

  for (const keyGroup of groupSortedBy(sorted, keyOf)) {
    const key = keyOf(keyGroup[0]);
    const items = [];

    for (const nameGroup of groupSortedBy(keyGroup, c => c.name)) {
      let first = true;
      for (const part of nameGroup) {
        if (first) {
          items.push('_' + encodeName(part.name));
          first = false;
        } else {
          items.push('');
        }
        items.push(...part.cells);
      }
    }

    parts.push(argsForGroup(key, items));
  }

  return parts.join('');
};
