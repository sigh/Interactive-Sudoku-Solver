// Samurai Sudoku by Angelo
// https://app.crackingthecryptic.com/sudoku/bRdpR6rNrb
// (Cracking the Cryptic: https://www.youtube.com/watch?v=LEpobQHVVIg)
//
// Five overlapping classic sudokus in the Samurai cross: each corner grid
// shares one 3x3 box with the centre grid. Normal sudoku rules apply within
// each of the five grids.
//
// The cross is a single 21x21 Raw grid. Cells outside all five grids hold 0,
// and every row, column and box of each grid contains exactly 1-9, which also
// keeps 0 out of the grids.

const shape = new Shape('21x21', '0-9', 'Raw');

// Top-left cell of each grid: top-left, top-right, centre, bottom-left,
// bottom-right.
const ORIGINS = [[1, 1], [1, 13], [7, 7], [13, 1], [13, 13]];
const inGrid = (r, c) => ORIGINS.some(([r0, c0]) =>
  r >= r0 && r < r0 + 9 && c >= c0 && c < c0 + 9);

// Keyed by the sorted cells, so the four shared boxes are only added once.
const houses = new Map();
for (const [r0, c0] of ORIGINS) {
  for (let i = 0; i < 9; i++) {
    const row = [], col = [], box = [];
    for (let j = 0; j < 9; j++) {
      row.push(makeCellId(r0 + i, c0 + j));
      col.push(makeCellId(r0 + j, c0 + i));
      box.push(makeCellId(
        r0 + 3 * Math.floor(i / 3) + Math.floor(j / 3),
        c0 + 3 * (i % 3) + (j % 3)));
    }
    for (const house of [row, col, box]) {
      houses.set([...house].sort().join(), house);
    }
  }
}
const houseConstraints = [...houses.values()].map(
  house => new ContainExact('1_2_3_4_5_6_7_8_9', ...house));

const outside = [];
for (let r = 1; r <= 21; r++) {
  for (let c = 1; c <= 21; c++) {
    if (!inGrid(r, c)) outside.push(new Given(makeCellId(r, c), 0));
  }
}

// [row, column, digit]
const givens = [
  [1, 1, 3], [1, 9, 7], [1, 13, 6], [1, 14, 5], [1, 19, 1],
  [2, 3, 6], [2, 6, 9], [2, 15, 8], [2, 17, 7], [2, 19, 3], [2, 20, 9],
  [3, 1, 9], [3, 2, 2], [3, 3, 1], [3, 7, 4], [3, 9, 8], [3, 17, 3], [3, 21, 6],
  [4, 1, 1], [4, 4, 8], [4, 15, 5], [4, 16, 7], [4, 18, 2],
  [5, 2, 4], [5, 4, 6], [5, 8, 2], [5, 13, 4], [5, 16, 8], [5, 21, 9],
  [6, 2, 3], [6, 4, 4], [6, 5, 7], [6, 19, 8], [6, 21, 1],
  [7, 3, 5], [7, 6, 2], [7, 11, 5], [7, 18, 3],
  [8, 1, 2], [8, 3, 4], [8, 4, 3], [8, 18, 7],
  [9, 5, 6], [9, 16, 2], [9, 21, 8],
  [10, 7, 9], [10, 10, 6],
  [11, 7, 4], [11, 8, 3], [11, 11, 7], [11, 12, 5], [11, 15, 6],
  [12, 11, 9], [12, 13, 8],
  [13, 4, 9], [13, 5, 2], [13, 17, 3], [13, 19, 8],
  [14, 4, 8], [14, 9, 7], [14, 18, 6], [14, 20, 3],
  [15, 6, 4], [15, 8, 9], [15, 13, 6], [15, 21, 2],
  [16, 2, 4], [16, 8, 1], [16, 14, 6], [16, 20, 7],
  [17, 5, 8], [17, 9, 2], [17, 14, 8], [17, 15, 1], [17, 19, 5],
  [18, 2, 9], [18, 3, 7], [18, 15, 3], [18, 18, 1],
  [19, 5, 5], [19, 8, 6], [19, 13, 9], [19, 18, 8], [19, 20, 6], [19, 21, 4],
  [20, 1, 3], [20, 2, 8], [20, 9, 1], [20, 16, 1],
  [21, 1, 6], [21, 5, 1], [21, 8, 4], [21, 9, 5], [21, 16, 2], [21, 18, 4], [21, 20, 5],
].map(([r, c, digit]) => new Given(makeCellId(r, c), digit));

return [shape, ...houseConstraints, ...outside, ...givens];
