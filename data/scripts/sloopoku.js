// Sloopoku by Piatato
// https://app.crackingthecryptic.com/sudoku/6mBf9mr992
// (Cracking the Cryptic: https://www.youtube.com/watch?v=uBc80Z91uK4)
//
// Normal sudoku. A clue outside the grid is the sum of the digits sandwiched
// between the 1 and the 9 of that row or column. A loop is drawn through every
// cell except the cells containing a 1, and it may not branch, intersect or
// cross itself.
//
// The loop runs alongside itself (72 of the 81 cells are on it), so cell
// connectivity alone can't prove it is one loop. Instead, the loop lives on a
// 17x17 layer where odd rows and columns are the cells and the nodes between
// them are the edges a loop can use. Every cell on the loop uses exactly two
// of its edges, and every cell off it uses none, so the used nodes form
// disjoint loops; connecting them proves there is only one.

const OFF = 1, ON = 2;

const graph = cellGraph('9x9');
const geometry = graph.gridGeometry();

const layer = cellGraph('17x17~2~Raw').makeOverlay('VL');
const loop = layer.toVar('loop');
const node = (row, col) => loop.cell(row, col);
const cellNode = (cell) => {
  const { row, col } = parseCellId(cell);
  return node(2 * row - 1, 2 * col - 1);
};

// A cell is on the loop exactly when it isn't a 1.
const onLoopKey = Pair.fnToKey(
  (digit, flag) => (digit === 1) === (flag === OFF), geometry.numValues);
const onLoop = graph.cells().map(cell =>
  new Pair(onLoopKey, 'on-loop', cell, cellNode(cell)));

// A loop cell uses two edges; any other cell uses none.
const degreeSpec = NFA.encodeSpec({
  startState: { on: null, used: 0 },
  transition: ({ on, used }, value) => {
    if (on === null) return { on: value === ON, used };
    used += value === ON;
    return used <= (on ? 2 : 0) ? { on, used } : undefined;
  },
  accept: ({ on, used }) => used === (on ? 2 : 0),
}, geometry);
const degrees = graph.cells().map(cell => {
  const vertex = cellNode(cell);
  return new NFA(degreeSpec, 'loop-degree', vertex, ...layer.neighbours(vertex));
});

// Nodes between four cells are corners, never part of the loop.
const corners = [];
for (let row = 2; row < 17; row += 2) {
  for (let col = 2; col < 17; col += 2) corners.push(new Given(node(row, col), OFF));
}

const sandwiches = [
  [32, graph.column(2)], [20, graph.column(4)], [10, graph.column(5)],
  [9, graph.column(6)], [10, graph.column(7)], [6, graph.column(8)],
  [31, graph.row(2)], [21, graph.row(3)], [29, graph.row(6)],
  [7, graph.row(7)], [25, graph.row(8)], [13, graph.row(9)],
].map(([total, cells]) => Sandwich.fromCells(total, cells, geometry));

return [
  new Shape('9x9'),
  loop,
  layer.makeReplicate(new Given(node(1, 1), OFF, ON)),
  ...onLoop,
  ...degrees,
  ...corners,
  new ConnectedValues('VL', ON),
  ...sandwiches,
];
