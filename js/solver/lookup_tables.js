const { memoize, Base64Codec } = await import('../util.js' + self.VERSION_PARAM);

export class LookupTables {
  static _VERIFIED_CALL_TOKEN = {};

  static get = memoize((numValues) => {
    return new LookupTables(this._VERIFIED_CALL_TOKEN, numValues);
  });

  static fromValue = (i) => {
    return 1 << (i - 1);
  };

  static fromIndex = (i) => {
    return 1 << i;
  };

  static fromValuesArray = (xs) => {
    let result = 0;
    for (const x of xs) {
      result |= this.fromValue(x);
    }
    return result;
  };

  static fromOffsetValue = (v, offset) => {
    return 1 << (v - offset - 1);
  };

  static fromOffsetValuesArray = (values, offset) => {
    let result = 0;
    for (const v of values) {
      result |= this.fromOffsetValue(v, offset);
    }
    return result;
  };

  static toValue(v) {
    return 32 - Math.clz32(v);
  };

  static maxValue(v) {
    return 32 - Math.clz32(v);
  };

  static minValue(v) {
    return 32 - Math.clz32(v & -v);
  };

  // Combines min and max into a single integer:
  // Layout: [min: 16 bits, max: 16 bits]
  // The extra bits allow these values to be summed to determine the total
  // of mins and maxs.
  // 16-bits ensures we won't overflow.
  // (Since we only support 16x16 grids,the max sum is 16*16*16 = 4096)
  static minMax16bitValue(v) {
    return 0x200020 - (Math.clz32(v & -v) << 16) - Math.clz32(v);
  }

  static valueRangeInclusive(v) {
    return (1 << (32 - Math.clz32(v))) - (v & -v);
  };

  static valueRangeExclusive(v) {
    return (1 << (31 - Math.clz32(v))) - ((v & -v) << 1);
  };

  static allValues(numValues) {
    return (1 << numValues) - 1;
  };

  static toIndex(v) {
    return 31 - Math.clz32(v);
  };

  static toValuesArray(values) {
    let result = [];
    while (values) {
      let value = values & -values;
      values ^= value;
      result.push(LookupTables.toValue(value));
    }
    return result;
  }

  static toOffsetValue(v, offset) {
    return LookupTables.toValue(v) + offset;
  }

  static toOffsetValuesArray(values, offset) {
    return LookupTables.toValuesArray(values).map(v => v + offset);
  }

  constructor(verifiedCallToken, numValues) {
    if (verifiedCallToken !== this.constructor._VERIFIED_CALL_TOKEN) {
      throw new Error('Use LookupTables.get(geometry.numValues)');
    }

    this.allValues = LookupTables.allValues(numValues);
    this.combinations = 1 << numValues;

    const combinations = this.combinations;

    this.sum = (() => {
      let table = new Uint8Array(combinations);
      for (let i = 1; i < combinations; i++) {
        // SUM is the value of the lowest set bit plus the sum  of the rest.
        table[i] = table[i & (i - 1)] + LookupTables.toValue(i & -i);
      }
      return table;
    })();

    // Combines useful info about the range of numbers in a cell.
    // Designed to be summed, so that the aggregate stats can be found.
    // Layout: [isFixed: 4 bits, fixed: 8 bits, min: 8 bits, max: 8 bits]
    //
    // Sum of isFixed gives the number of fixed cells.
    // Sum of fixed gives the sum of fixed cells.
    this.rangeInfo = (() => {
      const table = new Uint32Array(combinations);
      for (let i = 1; i < combinations; i++) {
        const max = LookupTables.maxValue(i);
        const min = LookupTables.minValue(i);
        const fixed = (i & (i - 1)) ? 0 : LookupTables.toValue(i);
        const isFixed = fixed ? 1 : 0;
        table[i] = ((isFixed << 24) | (fixed << 16) | (min << 8) | max);
      }
      // If there are no values, set a high value for isFixed to indicate the
      // result is invalid. This is intended to be detectable after summing.
      table[0] = numValues << 24;
      return table;
    })();

    this.reverse = (() => {
      let table = new Uint16Array(combinations);
      for (let i = 1; i <= numValues; i++) {
        table[LookupTables.fromValue(i)] =
          LookupTables.fromValue(numValues + 1 - i);
      }
      for (let i = 1; i < combinations; i++) {
        table[i] = table[i & (i - 1)] | table[i & -i];
      }
      return table;
    })();

    const NUM_BITS_BASE64 = 6;
    const keyArr = new Uint8Array(
      Base64Codec.lengthOf6BitArray(numValues * numValues));
    const baseInv = new Uint16Array(numValues);

    this.forBinaryKey = memoize((key) => {
      const table = new Uint16Array(combinations);

      keyArr.fill(0);
      baseInv.fill(0);
      Base64Codec.decodeTo6BitArray(key, keyArr);

      // Populate base cases, where there is a single value set.
      let keyIndex = 0;
      let vIndex = 0;
      for (let i = 0; i < numValues; i++) {
        for (let j = 0; j < numValues; j++) {
          const v = keyArr[keyIndex] & 1;
          table[1 << i] |= v << j;
          baseInv[j] |= v << i;

          keyArr[keyIndex] >>= 1;
          if (++vIndex === NUM_BITS_BASE64) {
            vIndex = 0;
            keyIndex++;
          }
        }
      }

      let isSymmetric = true;
      for (let i = 0; i < numValues; i++) {
        if (table[1 << i] !== baseInv[i]) {
          isSymmetric = false;
          break;
        }
      }

      // To fill in the rest, OR together all the valid settings for each value
      // set. Symmetric relations share a single table.
      for (let i = 1; i < combinations; i++) {
        table[i] = table[i & (i - 1)] | table[i & -i];
      }
      if (isSymmetric) return [table, table];

      const tableInv = new Uint16Array(combinations);
      for (let i = 0; i < numValues; i++) tableInv[1 << i] = baseInv[i];
      for (let i = 1; i < combinations; i++) {
        tableInv[i] = tableInv[i & (i - 1)] | tableInv[i & -i];
      }
      return [table, tableInv];
    });

    // Checks that if (X, V) is a valid pair and (V, Y) is valid, then
    // (X, Y) is valid.
    this.binaryKeyIsTransitive = memoize((key) => {
      const [t0, t1] = this.forBinaryKey(key);
      for (let i = 0; i < numValues; i++) {
        const v = 1 << i;
        let validPred = t1[v];
        const validSucc = t0[v];

        while (validPred) {
          const x = validPred & -validPred;
          validPred ^= x;
          if ((validSucc & ~t0[x]) !== 0) {
            return false;
          }
        }
      }

      return true;
    });
  }
}