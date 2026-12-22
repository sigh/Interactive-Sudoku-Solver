import { ensureGlobalEnvironment } from './test_env.js';
import { guardListExclusions } from './cell_exclusion_guard.js';

ensureGlobalEnvironment();
const { CellExclusions } = await import('../../js/solver/engine.js');
CellExclusions.prototype.getListExclusions = guardListExclusions(
  CellExclusions.prototype.getListExclusions);
