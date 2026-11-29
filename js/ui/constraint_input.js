const {
  autoSaveField,
  clearDOMNode,
  deferUntilAnimationFrame,
  sessionAndLocalStorage,
  toggleDisabled,
  isIterable
} = await import('../util.js' + self.VERSION_PARAM);
const {
  SudokuConstraint,
  SudokuConstraintBase,
  OutsideConstraintBase,
  binaryKeyToFnString,
  encodedNFAToJsSpec
} = await import('../sudoku_constraint.js' + self.VERSION_PARAM);
const { CellGeometry } = await import('../cell_geometry.js' + self.VERSION_PARAM);

export class CollapsibleContainer {
  constructor(element, defaultOpen) {
    this._element = element;
    this._setUp(defaultOpen);
  }

  allowInComposite() {
    this._element.classList.add('allow-in-composite');
    return this;
  }

  _setUp(defaultOpen) {
    const element = this._element;
    element.classList.add('collapsible-container');

    const anchor = element.firstElementChild;
    anchor.classList.add('collapsible-anchor');
    anchor.onclick = (e) => this.toggleOpen();
    this._anchorElement = anchor;

    const body = anchor.nextElementSibling;
    body.classList.add('collapsible-body');
    this._bodyElement = body;

    this.toggleOpen(defaultOpen);

    // Handle auto-save.
    const autoSaveId = element.getAttribute('id') || element.parentNode.getAttribute('id');
    if (!autoSaveId) {
      console.error('Collapsible container must have an id attribute.');
      return;
    }
    this._autoSaveKey = `autoSave-collapsible-${autoSaveId}`;
    const savedValue = sessionAndLocalStorage.getItem(this._autoSaveKey);
    if (savedValue) this.toggleOpen(savedValue === 'true');
  }

  isOpen() {
    return this._element.classList.contains('container-open');
  }

  toggleOpen(open) {
    const oldIsOpen = this.isOpen();
    const newIsOpen = this._element.classList.toggle('container-open', open);
    if (oldIsOpen !== newIsOpen) {
      sessionAndLocalStorage.setItem(this._autoSaveKey, newIsOpen.toString());
    }
    return this;
  }

  element() {
    return this._element;
  }

  bodyElement() {
    return this._bodyElement;
  }

  anchorElement() {
    return this._anchorElement;
  }

  _hasActiveElement() {
    // Calculate this directly from the DOM so we know the visuals are always
    // synced up.
    // We could make this more efficient by caching the elements.
    const checkboxes = this._bodyElement.querySelectorAll(
      'input[type="checkbox"]');
    for (const checkbox of checkboxes) {
      if (checkbox.checked) return true;
    }
    const chipViews = this._bodyElement.querySelectorAll('.chip-view');
    for (const chipView of chipViews) {
      if (chipView.hasChildNodes()) return true;
    }
    return false;
  }

  updateActiveHighlighting() {
    const hasActive = this._hasActiveElement();
    this._element.classList.toggle('constraint-panel-highlight', hasActive);
  }
}

export class ConstraintCategoryInput {
  static IS_LAYOUT = false;

  constructor(collection) {
    this.collection = collection;
  }

  // listeners for when constraints are added or removed.
  onAddConstraint(constraint) { }
  onRemoveConstraint(constraint) { }

  clear() { }

  reshape(geometry) { }

  setUpdateCallback(fn) {
    this._updateCallback = fn || (() => { });
  }

  runUpdateCallback() {
    this._updateCallback();
  }

  static _ERROR_TIMEOUT_MS = 6000;

  // Surface a transient error in this category's error notice, if it has one.
  _showError(message) {
    if (!this._errorElem) return;
    this._errorElem.textContent = message;
    this._errorElem.style.display = '';
    clearTimeout(this._errorTimeout);
    this._errorTimeout = setTimeout(
      () => this._clearError(), ConstraintCategoryInput._ERROR_TIMEOUT_MS);
  }

  _clearError() {
    if (!this._errorElem) return;
    clearTimeout(this._errorTimeout);
    this._errorElem.textContent = '';
    this._errorElem.style.display = 'none';
  }

  // Returns the input element for a constraint type, or null if not found.
  getConstraintInputElement(constraintClass) {
    return null;
  }

  // Find all constraint types that are associated with this category.
  static constraintClasses() {
    const name = this.name;
    const classes = [...Object.values(SudokuConstraint)].filter(
      t => t.CATEGORY === name);
    classes.sort((a, b) => a.displayName().localeCompare(b.displayName()));
    return classes;
  }

}

ConstraintCategoryInput.Shape = class Shape extends ConstraintCategoryInput {
  static IS_LAYOUT = true;

  constructor(collection) {
    super(collection);
    this._geometry = null;
    this._setUp();
  }

  _setUp() {
    const panel = document.getElementById('shape-panel');
    this._collapsibleContainer = new CollapsibleContainer(
      panel, /* defaultOpen= */ true);

    this._shapeSpecInput = document.getElementById('shape-input');
    this._gridTypeSelect = document.getElementById('grid-type-input');
    this._minSelect = document.getElementById('value-range-min');
    this._maxSelect = document.getElementById('value-range-max');
    this._shapeErrorElem = document.getElementById('shape-input-error');
    this._varForm = document.forms['var-constraint-input'];

    this._setUpGridInput();
    this._setUpGridTypeInput();
    this._setUpValueRangeDropdowns();
    this._setUpVarInput();
  }

  static _SHAPE_PRESETS = ['9x9', '6x6', '16x16'];

  _setUpGridInput() {
    const input = this._shapeSpecInput;
    this._dropdown = document.getElementById('shape-dropdown');
    this._highlightedIndex = -1;
    this._buildShapeDropdown();

    this._dropdown.onmouseleave = () => this._highlightDropdownItem(-1);

    const showDropdown = () => this._dropdown.classList.add('dropdown-open');
    input.addEventListener('focus', showDropdown);
    input.addEventListener('click', showDropdown);
    input.addEventListener('input', () => {
      showDropdown();
      // An error stays until the text that caused it is edited.
      this._setShapeError('');
    });
    input.addEventListener('blur', () => {
      this._hideDropdown();
      this._applyShape();
    });

    // Arrow keys move within the items, and always land on one.
    const moveHighlight = (delta) => {
      showDropdown();
      this._highlightDropdownItem(Math.max(0, Math.min(
        this._highlightedIndex + delta, this._dropdownItems.length - 1)));
      input.select();
    };

    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        moveHighlight(1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        moveHighlight(-1);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        // If an item is highlighted and the entire input is selected.
        // Check that to ensure that the user intends to select the highlighted
        // item, rather than just pressing enter to accept the current input.
        const allSelected =
          input.selectionStart === 0 &&
          input.selectionEnd === input.value.length;
        if (this._highlightedIndex >= 0 && allSelected) {
          const action = this._dropdownActions[this._highlightedIndex];
          this._hideDropdown();
          action();
        } else {
          this._hideDropdown();
          this._applyShape();
        }
      } else if (e.key === 'Escape') {
        this._hideDropdown();
      }
    });
  }

  _hideDropdown() {
    this._dropdown.classList.remove('dropdown-open');
    this._highlightDropdownItem(-1);
  }

  _highlightDropdownItem(index) {
    this._dropdownItems.forEach(
      (item, i) => item.classList.toggle('highlighted', i === index));
    this._highlightedIndex = index;
  }

  // The dropdown lists the dimension presets.
  _buildShapeDropdown() {
    const itemsElem = document.getElementById('shape-dropdown-items');
    this._dropdownActions = this.constructor._SHAPE_PRESETS.map(spec => () => {
      this._shapeSpecInput.value = spec;
      this._applyShape();
    });
    this._dropdownItems = this.constructor._SHAPE_PRESETS.map((spec, i) => {
      const item = document.createElement('div');
      item.className = 'shape-dropdown-item';
      item.textContent = spec;
      item.onmousedown = (e) => {
        e.preventDefault();
        this._hideDropdown();
        this._dropdownActions[i]();
      };
      item.onmouseenter = () => this._highlightDropdownItem(i);
      itemsElem.appendChild(item);
      return item;
    });
  }

  _setUpGridTypeInput() {
    const select = this._gridTypeSelect;
    this._setSelectOptions(
      select, CellGeometry.GRID_TYPES, CellGeometry.DEFAULT_GRID_TYPE);
    select.onchange = () => this._applyGridType(select.value);
  }

  _applyGridType(gridType) {
    this._trySetShape(() => this._geometry.withGridType(gridType));
  }

  // Every shape control applies its change through here. A refused shape is
  // explained in the panel's error notice. Typed text is kept, marked
  // invalid, so it can be fixed; the selects revert to the current shape.
  _trySetShape(makeGeometry, { fromText = false } = {}) {
    try {
      this.collection.setShape(makeGeometry());
    } catch (e) {
      if (!fromText) this._showShape(this._geometry);
      this._setShapeError(e.message, { inputInvalid: fromText });
    }
  }

  _setShapeError(message, { inputInvalid = false } = {}) {
    this._shapeErrorElem.textContent = message;
    this._shapeSpecInput.setCustomValidity(inputInvalid ? message : '');
  }

  // Shows `geometry` in the shape controls, clearing any error.
  _showShape(geometry) {
    this._shapeSpecInput.value = geometry.gridDimsStr;
    this._gridTypeSelect.value = geometry.gridType;
    this._updateValueRangeDropdowns(geometry);
    this._setShapeError('');
  }

  _setUpValueRangeDropdowns() {
    const onchange = () => {
      this._applyValueRange(+this._minSelect.value, +this._maxSelect.value);
    };
    this._minSelect.onchange = onchange;
    this._maxSelect.onchange = onchange;
  }

  _applyShape() {
    const text = this._shapeSpecInput.value.trim();
    // A cleared input goes back to the current shape.
    if (!text) {
      this._showShape(this._geometry);
      return;
    }
    // Re-entering the current dims is a no-op, so it does not reset the
    // value range.
    if (text === this._geometry.gridDimsStr) return;
    // The grid type has its own input, so typing dimensions preserves it
    // unless the spec sets one explicitly.
    this._trySetShape(
      () => CellGeometry.fromShapeSpec(text, this._geometry.gridType),
      { fromText: true });
  }

  _applyValueRange(min, max) {
    this._trySetShape(() => this._geometry.withValueRange(min, max));
  }

  _setSelectOptions(select, values, selected) {
    clearDOMNode(select);
    for (const v of values) {
      const opt = document.createElement('option');
      opt.value = v;
      opt.textContent = v;
      select.appendChild(opt);
    }
    select.value = selected;
  }

  _updateValueRangeDropdowns(geometry) {
    const minValue = geometry.minValue();

    this._setSelectOptions(this._minSelect, [0, 1], minValue);

    // The max options run from the constructor's numValues floor up to
    // MAX_NUM_VALUES.
    const maxLow = minValue + CellGeometry.numValuesFloor(
      geometry.numRows, geometry.numCols, geometry.gridType) - 1;
    const maxHigh = minValue + CellGeometry.MAX_NUM_VALUES - 1;
    this._setSelectOptions(
      this._maxSelect,
      Array.from({ length: maxHigh - maxLow + 1 }, (_, i) => maxLow + i),
      geometry.maxValue());
  }

  // Called with the page's geometry before the panel is shown, so the shape
  // controls can rely on `_geometry` being set.
  reshape(geometry) {
    this._geometry = geometry;
    this._showShape(geometry);
    // The size field resets to the new shape's dimensions.
    this._varForm['var-count'].value = '';
    this._updateVarSizeDefault();
    this._updateVarPrefixDefault();
    // Only the prefix prefill depends on the var cell groups.
    geometry.onVarCellsChanged(() => this._updateVarPrefixDefault());
  }

  // Prefill the size field with the grid's dimensions. A user-typed value is
  // left alone.
  _updateVarSizeDefault() {
    const input = this._varForm['var-count'];
    if (input.value && input.value !== this._autoSize) return;
    this._autoSize = this._geometry.gridDimsStr;
    input.value = this._autoSize;
  }

  // Prefill the prefix field with the first unused letter. A user-typed value
  // (anything other than the previous prefill) is left alone.
  _updateVarPrefixDefault() {
    const input = this._varForm['var-prefix'];
    if (input.value && input.value !== this._autoPrefix) return;
    const used = new Set(
      this._geometry.varCellGroups().map(g => g.prefix));
    this._autoPrefix = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].find(
      c => !used.has('V' + c)) || '';
    input.value = this._autoPrefix;
  }

  _setUpVarInput() {
    const form = this._varForm;
    const errorElem = document.getElementById('var-constraint-input-error');

    const prefixInput = form['var-prefix'];
    prefixInput.addEventListener('input', () => {
      prefixInput.value = prefixInput.value.toUpperCase();
      errorElem.textContent = '';
    });

    form.onsubmit = e => {
      e.preventDefault();
      const prefix = prefixInput.value.trim();
      const label = form['var-label'].value.trim();
      const size = form['var-count'].value.trim();

      try {
        const constraint = new SudokuConstraint.Var(prefix, label, size);
        this.collection.addConstraint(constraint);
        this.runUpdateCallback();
        errorElem.textContent = '';
        // A consumed single-letter prefix advances to the next free letter;
        // a multi-letter prefix is deliberate and left alone.
        if (prefix.length === 1) {
          prefixInput.value = '';
          this._updateVarPrefixDefault();
        }
      } catch (err) {
        errorElem.textContent = err.message;
      }
      return false;
    };
  }

  getConstraintInputElement(constraintClass) {
    if (constraintClass === SudokuConstraint.Var) {
      return this._varForm['var-prefix'];
    }
    if (!this.constructor.constraintClasses().includes(constraintClass)) {
      return null;
    }
    return this._shapeSpecInput;
  }
}

ConstraintCategoryInput.Experimental = class Experimental extends ConstraintCategoryInput {
}

ConstraintCategoryInput.Composite = class Composite extends ConstraintCategoryInput {
  constructor(collection, addUpdateListener, inputManager) {
    super(collection);
    this._inputManager = inputManager;
    this._geometry = null;
    const form = document.forms['composite-constraint-input'];
    this._form = form;
    this._collapsibleContainer = new CollapsibleContainer(
      form.firstElementChild,
      /* defaultOpen= */ false).allowInComposite();
    addUpdateListener(() => this._collapsibleContainer.updateActiveHighlighting());
    inputManager.addSelectionPreserver(form);

    this._setUpForm(form, collection);
  }

  reshape(geometry) {
    this._geometry = geometry;
  }

  _setUpForm(form, collection) {
    form['add-or'].onclick = () => {
      collection.addConstraint(new SudokuConstraint.Or([]));
      return false;
    };
    form['add-and'].onclick = () => {
      collection.addConstraint(new SudokuConstraint.And([]));
      return false;
    };

    form['add-replicate'].onclick = () => {
      const selectedCells = this._inputManager?.getSelection?.() || [];
      if (selectedCells.length === 0) {
        collection.addConstraint(new SudokuConstraint.Replicate([]));
        return false;
      }
      const originIdx = this._geometry.parseCellId(selectedCells[0]).cellIndex;
      const origin = this._geometry.makeCellIdFromIndex(
        this._geometry.cellGraph().cellPosition(originIdx)[2]);
      const bitset = SudokuConstraint.Replicate.encodeTargetCells(
        selectedCells, origin, this._geometry);
      collection.addConstraint(new SudokuConstraint.Replicate([], bitset, origin));
      return false;
    };
  }

  getConstraintInputElement(constraintClass) {
    if (constraintClass === SudokuConstraint.Or) {
      return this._form['add-or'];
    }
    if (constraintClass === SudokuConstraint.And) {
      return this._form['add-and'];
    }
    if (constraintClass === SudokuConstraint.Replicate) {
      return this._form['add-replicate'];
    }
    return null;
  }
}

class CheckboxCategoryInput extends ConstraintCategoryInput {
  constructor(collection, containerId) {
    super(collection);

    this._checkboxes = new Map();

    const initSingleCheckbox = (constraintClass, container, option) => {
      const constraint = new constraintClass(...(option ? [option.value] : []));
      const constraintCls = constraint.constructor;
      const key = constraint.toString();
      const checkboxId = `${containerId}-input-${this._checkboxes.size}`;

      const div = document.createElement('div');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.id = checkboxId;
      input.onchange = () => {
        if (input.checked) {
          try {
            this.collection.addConstraint(constraint);
            this._clearError();
          } catch (e) {
            input.checked = false;  // Revert: the constraint was not added.
            this._showError(e.message || e);
          }
        } else {
          removeAllOfType(this.collection, constraint);
          this._clearError();
        }
      };
      div.appendChild(input);

      const label = document.createElement('label');
      label.htmlFor = checkboxId;
      const displayName = constraintCls.displayName();
      label.textContent = `${displayName} ${option?.text || ''} `;
      div.appendChild(label);

      const tooltip = document.createElement('span');
      tooltip.className = 'tooltip';
      tooltip.setAttribute('data-text', constraintCls.DESCRIPTION);
      div.appendChild(tooltip);

      container.appendChild(div);

      this._checkboxes.set(key, {
        element: input,
        constraint,
      });
    };

    const container = document.getElementById(containerId);
    const constraintClasses = this.constructor.constraintClasses();
    for (const constraintClass of constraintClasses) {
      if (constraintClass.ARGUMENT_CONFIG) {
        for (const option of constraintClass.ARGUMENT_CONFIG.options) {
          initSingleCheckbox(constraintClass, container, option);
        }
      } else {
        initSingleCheckbox(constraintClass, container, null);
      }
    }

    this._errorElem = document.getElementById(`${containerId}-error`);
    container.appendChild(this._errorElem);
  }

  onAddConstraint(c) {
    const checkbox = this._checkboxes.get(c.toString());
    checkbox.element.checked = true;
  }

  onRemoveConstraint(c) {
    const checkbox = this._checkboxes.get(c.toString());
    checkbox.element.checked = false;
  }

  clear() {
    for (const item of this._checkboxes.values()) {
      item.element.checked = false;
    }
  }

  reshape(geometry) {
    for (const item of this._checkboxes.values()) {
      const disabled =
        !item.constraint.constructor.isValidForShape(geometry);
      item.element.disabled = disabled;
      item.element.parentElement.classList.toggle('disabled', disabled);
    }
  }

  getConstraintInputElement(constraintClass) {
    // Check if this checkbox category has this constraint type.
    for (const item of this._checkboxes.values()) {
      if (item.constraint.constructor === constraintClass) {
        return item.element;
      }
    }
    return null;
  }
}

ConstraintCategoryInput.Global = class Global extends CheckboxCategoryInput {
  constructor(collection, addUpdateListener) {
    const element = document.getElementById('global-constraints-container');
    const container = new CollapsibleContainer(
      element, /* defaultOpen= */ true);
    addUpdateListener(() => container.updateActiveHighlighting());

    super(collection, container.bodyElement().id);
  }
}

ConstraintCategoryInput.LayoutCheckbox = class LayoutCheckbox extends CheckboxCategoryInput {
  static IS_LAYOUT = true;

  constructor(collection) {
    super(collection, 'layout-constraint-checkboxes');
  }
}

// Constraints which apply to a whole layer of cells: a var-cell group, or
// the grid itself.
ConstraintCategoryInput.CellGroup = class CellGroup extends ConstraintCategoryInput {
  constructor(collection) {
    super(collection);
    this._geometry = null;

    this._panel = document.getElementById('cell-group-constraint-container');
    new CollapsibleContainer(this._panel, /* defaultOpen= */ true);
    this._errorElem = document.getElementById('cell-group-constraint-error');

    this._form = document.forms['connected-values-input'];
    this._groupSelect = this._form['cell-group'];
    document.getElementById('connected-values-tooltip').setAttribute(
      'data-text', SudokuConstraint.ConnectedValues.DESCRIPTION);

    this._form.onsubmit = e => {
      e.preventDefault();
      try {
        this._clearError();
        this._addConnectedValues();
      } catch (err) {
        this._showError(err.message || err);
      }
      return false;
    };
  }

  reshape(geometry) {
    this._geometry = geometry;
    geometry.onVarCellsChanged(() => this._update());
    this._update();
  }

  _update() {
    this._panel.style.display = this._isApplicable() ? '' : 'none';
    this._updateTargets();
  }

  _isApplicable() {
    const geometry = this._geometry;
    return geometry.varCellGroups().length > 0
      || geometry.gridType !== CellGeometry.SUDOKU_GRID_TYPE;
  }

  _updateTargets() {
    const select = this._groupSelect;
    const selected = select.value;
    clearDOMNode(select);

    const addTarget = (prefix, text) => {
      const option = document.createElement('option');
      option.value = prefix;
      option.textContent = text;
      select.appendChild(option);
    };

    addTarget('', 'Grid');
    for (const group of this._geometry.varCellGroups()) {
      addTarget(
        group.prefix,
        CellGeometry.displayCellId(group.prefix)
        + (group.label ? `: ${group.label}` : ''));
    }

    // A group which no longer exists falls back to the grid.
    select.value = selected;
  }

  _parseValues() {
    const input = this._form['values'].value.trim();
    if (!input) throw new Error('Values are required.');
    const minValue = this._geometry.minValue();
    const maxValue = this._geometry.maxValue();
    return input.split(/[,\s]+/).map(str => {
      const value = +str;
      if (!Number.isInteger(value) || value < minValue || value > maxValue) {
        throw new Error(
          `Value must be between ${minValue} and ${maxValue}: ${str}`);
      }
      return value;
    });
  }

  _addConnectedValues() {
    const constraint = new SudokuConstraint.ConnectedValues(
      this._groupSelect.value,
      this._parseValues(),
      this._form['size'].value.trim());
    this.collection.addConstraint(constraint);
    this.runUpdateCallback();
  }

  getConstraintInputElement(constraintClass) {
    if (!this.constructor.constraintClasses().includes(constraintClass)) {
      return null;
    }
    // There is nothing to point at while the panel is hidden.
    return this._geometry && this._isApplicable() ? this._groupSelect : null;
  }
}

class MultiCellInput extends ConstraintCategoryInput {
  constructor(collection, inputManager, form) {
    super(collection);
    this._geometry = null;
    this._inputManager = inputManager;

    this._constraintClasses = this.constructor.constraintClasses();
    this._typeMap = new Map();

    this._selectionForm = form;
    this._setUp(form, this._constraintClasses, inputManager);

    this._collapsibleContainer = new CollapsibleContainer(
      form.firstElementChild,
      /* defaultOpen= */ true).allowInComposite();

    inputManager.onSelection(
      (selection) => this._onNewSelection(selection, form));
    inputManager.addSelectionPreserver(form);
    inputManager.registerFocusPanel(
      form, () => this._getFocusTarget());

    form.onsubmit = e => {
      this._handleSelection(form, inputManager);
      return false;
    };
  }

  getConstraintInputElement(constraintClass) {
    const typeData = this._typeMap.get(constraintClass.name);
    if (!typeData) return null;

    const select = this._selectionForm['constraint-type'];
    select.value = constraintClass.name;
    select.dispatchEvent(new Event('change'));
    return select;
  }

  _getFocusTarget() {
    // Focus on the form so we can immediately press enter.
    //   - If the value input is enabled then focus on it to make it easy to
    //     input a value.
    //   - Otherwise just focus on the submit button.
    const form = this._selectionForm;
    if (form['add-constraint'].disabled) return null;

    const type = form['constraint-type'].value;
    const typeData = this._typeMap.get(type);
    if (typeData?.valueElem && !typeData.valueElem.disabled) {
      return typeData.valueElem;
    }
    return form['add-constraint'];
  }

  reshape(geometry) {
    this._geometry = geometry;
  }

  _handleSelection(selectionForm, inputManager) {
    // Runs from form.onsubmit, so any throw here would be uncaught. Surface it
    // as a form error instead.
    try {
      this._clearError();
      this._addSelectedConstraint(selectionForm, inputManager);
    } catch (e) {
      this._showError(e.message || e);
    }
  }

  _addSelectedConstraint(selectionForm, inputManager) {
    const formData = new FormData(selectionForm);
    const type = formData.get('constraint-type');

    const constraintClass = SudokuConstraint[type];
    const typeData = this._typeMap.get(type);
    if (!typeData) throw new Error('Unknown constraint type: ' + type);

    if (constraintClass.MULTI_SEGMENT) {
      const segments = inputManager.getSelectionSegments();
      this.collection.addConstraint(new constraintClass(...segments));
      inputManager.setSelection([]);
      this.runUpdateCallback();
      return;
    }

    let cells = inputManager.getSelection();
    if (cells.length < 1) throw new Error('Selection too short.');
    if (typeData.elem.disabled) throw new Error('Invalid selection for ' + type);

    if (constraintClass.LOOPS_ALLOWED && formData.get('is-loop')) {
      cells.push('LOOP');
    }

    this._addConstraint(constraintClass, cells, formData);

    inputManager.setSelection([]);
    this.runUpdateCallback();
  }

  _addConstraint(constraintClass, cells, formData) {
    if (constraintClass.ARGUMENT_CONFIG) {
      const value = formData.get(constraintClass.name + '-value');
      this.collection.addConstraint(new constraintClass(value, ...cells));
    } else {
      this.collection.addConstraint(new constraintClass(...cells));
    }
  }

  _setUp(selectionForm, constraintClasses, inputManager) {
    const selectElem = selectionForm['constraint-type'];
    selectionForm.classList.add('disabled');
    this._errorElem = selectionForm.querySelector('.notice-error');
    const valueContainer = selectionForm.querySelector('.constraint-value');
    const valueElems = [];

    const loopContainer = selectionForm.querySelector('.constraint-loop');
    loopContainer.style.display = 'none';

    // Create the options.
    for (const constraintClass of constraintClasses) {
      const type = constraintClass.name;
      const typeData = {};
      this._typeMap.set(constraintClass.name, typeData);

      const option = document.createElement('option');
      option.value = type;
      option.textContent = constraintClass.displayName();
      option.title = constraintClass.DESCRIPTION.replace(/\s+/g, ' ').replace(/^\s/, '');
      selectElem.appendChild(option);
      typeData.elem = option;
      typeData.constraintClass = constraintClass;

      if (constraintClass.ARGUMENT_CONFIG) {
        const argConfig = constraintClass.ARGUMENT_CONFIG;
        let input;
        if (argConfig.options) {
          input = document.createElement('select');
          if (isIterable(argConfig.options)) {
            for (const { text, value } of argConfig.options) {
              const option = document.createElement('option');
              option.value = value;
              option.textContent = text;
              input.appendChild(option);
            }
          } else if (argConfig.options instanceof Function) {
            typeData.dynamicOptionsFn = this._setUpDynamicOptions(
              input, argConfig.options);
          } else {
            throw new Error('Invalid options for ' + type);
          }
        } else if (argConfig.long) {
          input = document.createElement('textarea');
          input.setAttribute('rows', '3');
          input.setAttribute('cols', '10');
          input.setAttribute('size', '8');
          input.setAttribute('placeholder', argConfig.label);
          // Allow submitting the form with enter, so it behaves like all
          // other inputs.
          // Shift-enter adds a new line.
          input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              selectionForm.requestSubmit();
            }
          });
        } else {
          input = document.createElement('input');
          input.setAttribute('type', 'text');
          input.setAttribute('size', '8');
          input.setAttribute('placeholder', argConfig.label);
        }
        input.setAttribute('name', type + '-value');
        if (argConfig.default !== undefined) {
          input.setAttribute('value', argConfig.default);
        }
        input.style.display = 'none';
        valueContainer.appendChild(input);
        typeData.valueElem = input;
        valueElems.push(input);
      }
    }

    // Update the form based on the selected constraint.
    const descriptionElem = selectionForm.querySelector('div.description');
    selectElem.onchange = () => {
      const type = selectElem.value;
      const typeData = this._typeMap.get(type);
      if (!typeData) return;

      if (typeData.valueElem) {
        valueContainer.style.visibility = 'visible';
        for (const elem of valueElems) {
          elem.style.display = 'none';
        }
        typeData.valueElem.style.display = 'inline';
        if (typeData.dynamicOptionsFn) {
          typeData.dynamicOptionsFn(inputManager.getSelection());
        }
        typeData.valueElem.focus({ preventScroll: true });
      } else {
        valueContainer.style.visibility = 'hidden';
      }

      const constraintClass = SudokuConstraint[type];
      if (constraintClass.LOOPS_ALLOWED) {
        loopContainer.style.display = 'block';
      } else {
        loopContainer.style.display = 'none';
      }

      descriptionElem.textContent = constraintClass.DESCRIPTION;

      if (!selectionForm.classList.contains('disabled')) {
        selectionForm['add-constraint'].disabled = typeData.elem.disabled;
      }
    };

    // Set cage as the default.
    this._typeMap.get(this.constructor.DEFAULT_TYPE).elem.selected = true;

    // Ensure select is initialized (but not selected).
    autoSaveField(selectElem);
    selectElem.onchange();
    document.activeElement?.blur();
  }

  _setUpDynamicOptions(input, optionsFn) {
    return (cells) => {
      const options = optionsFn(cells);
      if (!options.length) options.push({ text: 'Sets', value: '' });
      clearDOMNode(input);
      for (const { text, value } of options) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = text;
        input.appendChild(option);
      }
      input.disabled = cells.length === 0;
    };
  }

  _onNewSelection(selection, selectionForm) {
    const type = selectionForm['constraint-type'].value;
    this._clearError();

    // Only enable the selection panel if the selection is long enough.
    const disabled = (selection.length === 0);
    selectionForm['add-constraint'].disabled = disabled;
    selectionForm.classList.toggle('disabled', disabled);

    if (disabled) {
      // Reenable all the options, so that the user can select them and see
      // their descriptions.
      for (const typeData of this._typeMap.values()) {
        typeData.elem.disabled = false;
      }
      return;
    }

    for (const { elem, constraintClass } of this._typeMap.values()) {
      elem.disabled = !constraintClass.isValidCells(selection, this._geometry);
    }

    // Disable the add button if the current value is not valid.
    const typeData = this._typeMap.get(type);
    if (typeData.elem.disabled) {
      selectionForm['add-constraint'].disabled = true;
    }
    // Update dynamic options if needed.
    if (typeData.dynamicOptionsFn) {
      typeData.dynamicOptionsFn(selection);
    }
  }
}

ConstraintCategoryInput.LinesAndSets = class LinesAndSets extends MultiCellInput {
  static DEFAULT_TYPE = 'Cage';

  constructor(collection, inputManager) {
    super(collection, inputManager, document.forms['lines-and-sets-input']);
  }

  _addConstraint(constraintClass, cells, formData) {
    if (constraintClass === SudokuConstraint.Quad ||
      constraintClass === SudokuConstraint.ContainExact ||
      constraintClass === SudokuConstraint.ContainAtLeast) {
      const values = formData.get(constraintClass.name + '-value')
        .split(/[, ]+/).map(v => +v)
        .filter(v => Number.isInteger(v) && v >= this._geometry.minValue() && v <= this._geometry.maxValue());
      if (!values.length) return;
      if (constraintClass === SudokuConstraint.Quad) {
        const topLeftCell = this._geometry.makeCellIdFromIndex(Math.min(
          ...cells.map(c => this._geometry.parseCellId(c).cellIndex)));
        this.collection.addConstraint(new SudokuConstraint.Quad(topLeftCell, ...values));
      } else {
        this.collection.addConstraint(new constraintClass(values.join('_'), ...cells));
      }
    } else {
      super._addConstraint(constraintClass, cells, formData);
    }
  }
}

ConstraintCategoryInput.ChaosConstruction = class ChaosConstruction extends MultiCellInput {
  static DEFAULT_TYPE = 'ChaosArrow';

  constructor(collection, inputManager, addUpdateListener) {
    super(collection, inputManager, document.forms['chaos-constraint-input']);
    this._setVisible(false);
    addUpdateListener(() => {
      this._setVisible(
        collection.getConstraintsByType('ChaosConstruction').length > 0);
    });
  }

  _toRegionCell(cellId) {
    const cellIndex = this._geometry.parseCellId(cellId).cellIndex;
    if (cellIndex >= this._geometry.numGridCells) return cellId;
    return this._geometry.makeCellIdFromIndex(
      this._geometry.varCellsForGroup('CC')[cellIndex]);
  }

  _translateToCCCells(cells) {
    if (cells.some(
      c => this._geometry.parseCellId(c).cellIndex >= this._geometry.numGridCells)) {
      return cells;
    }
    return [cells[0], ...cells.map(c => this._toRegionCell(c))];
  }

  _chaosArrowCells() {
    const segments = this._inputManager.getSelectionSegments();
    const control = segments[0][0];
    const arms = [segments[0].slice(1), ...segments.slice(1)]
      .filter(arm => arm.length)
      .map(arm => [control, ...arm].map(c => this._toRegionCell(c)));
    return [control, ...arms];
  }

  _addConstraint(constraintClass, cells, formData) {
    if (constraintClass === SudokuConstraint.ChaosArrow) {
      cells = this._chaosArrowCells();
    } else if (cells.length > 1) {
      cells = this._translateToCCCells(cells);
    }
    if (constraintClass.ARGUMENT_CONFIG) {
      const value = formData.get(constraintClass.name + '-value');
      this.collection.addConstraint(
        new constraintClass(cells[0], value, ...cells.slice(1)));
    } else {
      this.collection.addConstraint(new constraintClass(...cells));
    }
  }

  _setVisible(visible) {
    this._selectionForm.style.display = visible ? '' : 'none';
  }
}

ConstraintCategoryInput.GivenCandidates = class GivenCandidates extends ConstraintCategoryInput {
  constructor(collection, inputManager) {
    super(collection);
    this._geometry = null;

    inputManager.onNewDigit(this._inputDigit.bind(this));

    this._multiValueInputPanel = new MultiValueInputPanel(
      inputManager,
      this._setValues.bind(this),
      (cell) => this._getCellValues(cell));
  }

  // Givens go into the selected composite if there is one, so they must also
  // be read and removed there.
  _targetCollection() {
    return this.collection.collectionFor(SudokuConstraint.Given);
  }

  _getCellConstraints(cell) {
    return this._targetCollection().getConstraintsByKey(cell).filter(
      c => c.constructor.CATEGORY === this.constructor.name);
  }

  _getCellValues(cell) {
    return this._getCellConstraints(cell).flatMap(c => c.values);
  }

  reshape(geometry) {
    this._geometry = geometry;
    this._multiValueInputPanel.reshape(geometry);
  }

  _inputDigit(cell, digit) {
    const values = this._getCellValues(cell);
    const currValue = values.length === 1 ? values[0] : null;
    const minValue = this._geometry.minValue();
    const maxValue = this._geometry.maxValue();

    let newValue;
    if (digit === null) {
      newValue = null;
    } else if (currValue === null) {
      newValue = digit;
    } else {
      newValue = currValue * 10 + digit;
      if (newValue > maxValue) newValue = digit;
    }

    if (newValue !== null && (newValue < minValue || newValue > maxValue)) {
      newValue = null;
    }

    this._multiValueInputPanel.updateFromCells([cell]);
    this._setValues([cell], newValue !== null ? [newValue] : []);
  }

  _setValues(cells, values) {
    for (const cell of cells) {
      if (values.length) {
        this.collection.addConstraint(
          new SudokuConstraint.Given(cell, ...values));
      } else {
        for (const c of this._getCellConstraints(cell)) {
          this._targetCollection().removeConstraint(c);
        }
      }
    }
  }

  getConstraintInputElement(constraintClass) {
    if (!this.constructor.constraintClasses().includes(constraintClass)) {
      return null;
    }
    return this._multiValueInputPanel._collapsibleContainer.element();
  }
}

ConstraintCategoryInput.Region = class Region extends ConstraintCategoryInput {
  static IS_LAYOUT = true;

  constructor(collection, inputManager, chipView) {
    super(collection);
    this._geometry = null;
    this._chipView = chipView;
    this._button = document.getElementById('add-jigsaw-button');

    this._regionSizeSelect = document.getElementById('region-size-select');
    this._sameValuesCheckbox = document.getElementById('region-same-values-checkbox');

    this._setUpButton(inputManager);
    this._setUpRegionSizeSelect();
    this._setUpSameValuesCheckbox();
  }

  _setUpRegionSizeSelect() {
    const select = this._regionSizeSelect;

    select.onchange = () => {
      if (!this._geometry) return;
      const selected = +select.value;

      for (const c of this.collection.getConstraintsByKey('RegionSize')) {
        this.collection.removeConstraint(c);
      }
      for (const c of this.collection.getConstraintsByType('Jigsaw')) {
        this.collection.removeConstraint(c);
      }
      const defaultSize = CellGeometry.defaultNumValues(
        this._geometry.numRows, this._geometry.numCols);
      if (selected !== defaultSize) {
        this.collection.addConstraint(new SudokuConstraint.RegionSize(selected));
      }
    };
  }

  _setUpSameValuesCheckbox() {
    const checkbox = this._sameValuesCheckbox;

    checkbox.onchange = () => {
      if (checkbox.checked) {
        this.collection.addConstraint(new SudokuConstraint.RegionSameValues());
      } else {
        for (const c of this.collection.getConstraintsByKey('RegionSameValues')) {
          this.collection.removeConstraint(c);
        }
      }
    };
  }

  _updateRegionSizeSelectForShape(geometry) {
    const select = this._regionSizeSelect;
    const checkboxContainer = this._sameValuesCheckbox.parentNode;

    // Hide when numValues is default.
    if (geometry.isDefaultNumValues()) {
      select.parentNode.style.display = 'none';
      checkboxContainer.style.display = 'none';
      return;
    }

    select.parentNode.style.display = 'block';
    checkboxContainer.style.display = 'block';

    const defaultNumValues = CellGeometry.defaultNumValues(
      geometry.numRows, geometry.numCols);
    const numValues = geometry.numValues;

    // Populate options (exactly two values).
    clearDOMNode(select);
    for (const v of [defaultNumValues, numValues]) {
      const opt = document.createElement('option');
      opt.value = v;
      opt.textContent = v;
      select.appendChild(opt);
    }

    // Default selection is defaultNumValues (no constraint).
    select.value = defaultNumValues;
  }

  _setUpButton(inputManager) {
    const button = this._button;
    button.onclick = () => {
      const cells = inputManager.getSelection();
      this.collection.addConstraint(
        new SudokuConstraint.Jigsaw(this._geometry.name, ...cells));
      this.runUpdateCallback();
    };

    button.disabled = true;
    inputManager.onSelection((selection) => {
      const isValid = this._cellsAreValidJigsawPiece(selection);
      button.disabled = !isValid;
    });

    // Register for focus restoration.
    inputManager.registerFocusPanel(
      button.closest('fieldset') || button.parentElement,
      () => !button.disabled ? button : null);
  }

  reshape(geometry) {
    this._geometry = geometry;
    this.clear();
    this._updateRegionSizeSelectForShape(geometry);
  }

  _cellsAreValidJigsawPiece(cells) {
    const geometry = this._geometry;
    if (!geometry) return false;

    const requiredLength = geometry.isDefaultNumValues()
      ? geometry.numValues : +this._regionSizeSelect.value;
    if (cells.length !== requiredLength) return false;

    // Var cells are not valid in jigsaw pieces.
    if (cells.some(c => geometry.parseCellId(c).row === undefined)) return false;

    // Check that we don't conflict with any existing constraints.
    for (const cell of cells) {
      if (this.collection.getConstraintsByKey(cell).some(
        c => c.constructor.CATEGORY === this.constructor.name)) {
        return false;
      }
    }

    return true;
  }

  onAddConstraint(c) {
    if (c.type === SudokuConstraint.RegionSize.name) {
      this._regionSizeSelect.value = c.size;
    } else if (c.type === SudokuConstraint.RegionSameValues.name) {
      this._sameValuesCheckbox.checked = true;
    }
  }

  onRemoveConstraint(c) {
    if (c.type === SudokuConstraint.RegionSize.name) {
      this._regionSizeSelect.value = CellGeometry.defaultNumValues(
        this._geometry?.numRows, this._geometry?.numCols);
    } else if (c.type === SudokuConstraint.RegionSameValues.name) {
      this._sameValuesCheckbox.checked = false;
    }
  }

  clear() {
    this._sameValuesCheckbox.checked = false;
  }

  getConstraintInputElement(constraintClass) {
    if (constraintClass !== SudokuConstraint.Jigsaw) {
      return null;
    }
    return this._button;
  }
}

ConstraintCategoryInput.OutsideClue = class OutsideClue extends ConstraintCategoryInput {
  constructor(collection, inputManager) {
    super(collection);
    this._outsideArrowMap = new Map();

    this._setUp(inputManager);
  }

  static _isValidValue(value, zeroOk) {
    if (value === '' || !Number.isFinite(+value)) return false;
    if (+value === 0 && !zeroOk) return false;
    return true;
  }

  reshape(geometry) {
    super.reshape(geometry);
    this._outsideArrowMap.clear();
    const diagonalCellMap = SudokuConstraint.LittleKiller.cellMap(geometry);
    for (const arrowId in diagonalCellMap) {
      this._outsideArrowMap.set(
        arrowId,
        [OutsideConstraintBase.CLUE_TYPE_DIAGONAL]);
    }
    for (const [arrowId, cells] of SudokuConstraintBase.fullLineCellMap(geometry)) {
      if (cells.length <= 1) continue;
      const clueTypes = [OutsideConstraintBase.CLUE_TYPE_DOUBLE_LINE];
      if (arrowId.endsWith(',1')) {
        clueTypes.push(OutsideConstraintBase.CLUE_TYPE_SINGLE_LINE);
      }
      this._outsideArrowMap.set(arrowId, clueTypes);
    }
  }

  _setUp(inputManager) {
    const outsideClueForm = document.forms['outside-clue-input'];
    this._outsideClueForm = outsideClueForm;

    this._collapsibleContainer = new CollapsibleContainer(
      document.getElementById('outside-clue-container'),
      /* defaultOpen= */ false).allowInComposite();

    this._populateOutsideClueForm(outsideClueForm);

    const clearOutsideClue = () => {
      let formData = new FormData(outsideClueForm);
      const arrowId = formData.get('id');
      const type = formData.get('type');
      const collection = this._targetCollection();
      const constraints = collection.getConstraintsByKey(arrowId).filter(
        c => c.type === type);
      for (const constraint of constraints) {
        collection.removeConstraint(constraint);
      }
      inputManager.setSelection([]);
    };
    outsideClueForm.onsubmit = e => {
      let formData = new FormData(outsideClueForm);
      let type = formData.get('type');
      let arrowId = formData.get('id');

      let value = formData.get('value');
      const constraintClass = SudokuConstraint[type];
      const zeroOk = constraintClass.ZERO_VALUE_OK;
      if (!this.constructor._isValidValue(value, zeroOk)) {
        clearOutsideClue();
        return false;
      }
      value = +value;

      this.collection.addConstraint(new constraintClass(arrowId, value));

      inputManager.setSelection([]);
      this.runUpdateCallback();
      return false;
    };
    inputManager.addSelectionPreserver(this._collapsibleContainer.element());
    inputManager.onOutsideArrowSelection(
      this._handleOutsideArrowSelection.bind(this));

    document.getElementById('outside-arrow-clear').onclick = clearOutsideClue;
  }

  // Clues go into the selected composite if it allows them, so they must also
  // be read and removed there. All clue types share a category, so any one
  // decides this.
  _targetCollection() {
    return this.collection.collectionFor(
      this.constructor.constraintClasses()[0]);
  }

  _handleOutsideArrowSelection(arrowId) {
    const form = this._outsideClueForm;
    if (arrowId === null) {
      form.firstElementChild.disabled = true;
      return;
    }

    this._collapsibleContainer.toggleOpen(true);

    form.firstElementChild.disabled = false;
    form.id.value = arrowId;
    form.value.select();

    const clueTypes = this._outsideArrowMap.get(arrowId);

    // Enable only constraint types which are valid for this arrow.
    for (const input of form.type) {
      const constraintClass = SudokuConstraint[input.value];
      input.disabled = !clueTypes.includes(constraintClass.CLUE_TYPE);
    }

    // Find all existing constraints for this arrow.
    const constraintsForArrow = this._targetCollection().getConstraintsByKey(arrowId).filter(
      c => c.constructor.CATEGORY === this.constructor.name);

    // Ensure that the selected type is valid for this arrow.
    if (constraintsForArrow.length) {
      // If we have existing clues, then make sure the selection matches ones
      // of them.
      if (!constraintsForArrow.some(c => c.type === form.type.value)) {
        form.type.value = constraintsForArrow[0].type;
        form.dispatchEvent(new Event('change'));
      }
    } else if (!clueTypes.includes(SudokuConstraint[form.type.value]?.CLUE_TYPE)) {
      // Otherwise then select any valid clue type.
      for (const input of form.type) {
        const constraintClass = SudokuConstraint[input.value];
        if (clueTypes.includes(constraintClass.CLUE_TYPE)) {
          form.type.value = constraintClass.name;
          form.dispatchEvent(new Event('change'));
          break;
        }
      }
    }
  }

  _populateOutsideClueForm(form) {
    const container = form.getElementsByClassName(
      'outside-arrow-clue-types')[0];

    for (const constraintClass of this.constructor.constraintClasses()) {
      const type = constraintClass.name;
      const div = document.createElement('div');

      const id = `${type}-option`;

      const input = document.createElement('input');
      input.id = id;
      input.type = 'radio';
      input.name = 'type';
      input.value = type;
      div.appendChild(input);

      const label = document.createElement('label');
      label.setAttribute('for', id);
      label.textContent = constraintClass.displayName() + ' ';
      const tooltip = document.createElement('span');
      tooltip.classList.add('tooltip');
      tooltip.setAttribute('data-text', constraintClass.DESCRIPTION);
      label.appendChild(tooltip);
      div.appendChild(label);

      container.appendChild(div);
    }

    autoSaveField(form, 'type');
  }

  getConstraintInputElement(constraintClass) {
    const constraintClasses = this.constructor.constraintClasses();
    if (!constraintClasses.includes(constraintClass)) return null;

    this._outsideClueForm.type.value = constraintClass.name;
    this._outsideClueForm.dispatchEvent(new Event('change'));
    return this._outsideClueForm[`${constraintClass.name}-option`].parentNode;
  }
}

// Options which modify outside clue constraints. These are not tied to an
// arrow, so they live below the arrow-driven controls and are always enabled.
ConstraintCategoryInput.OutsideClueOption = class OutsideClueOption extends ConstraintCategoryInput {
  constructor(collection) {
    super(collection);
    this._selects = new Map();

    const container = document.getElementById('outside-clue-options');
    for (const constraintClass of this.constructor.constraintClasses()) {
      this._addSelect(constraintClass, container);
    }

    this._errorElem = document.getElementById('outside-clue-options-error');
    container.appendChild(this._errorElem);
  }

  _addSelect(constraintClass, container) {
    const argConfig = constraintClass.ARGUMENT_CONFIG;
    const defaultValue = argConfig.default ?? argConfig.options[0].value;
    // Template constraint so we can compute uniqueness keys and type.
    const templateConstraint = new constraintClass(defaultValue);
    const selectId = `outside-clue-options-select-${this._selects.size}`;

    const label = document.createElement('label');
    label.htmlFor = selectId;
    label.textContent = `${constraintClass.displayName()}: `;

    const tooltip = document.createElement('span');
    tooltip.className = 'tooltip';
    tooltip.setAttribute('data-text', constraintClass.DESCRIPTION);

    const select = document.createElement('select');
    select.id = selectId;
    for (const opt of argConfig.options) {
      const option = document.createElement('option');
      option.value = opt.value;
      option.textContent = opt.text;
      select.appendChild(option);
    }

    // If the selected value matches the default, we keep the constraint unset
    // (implicit default) to keep serialized strings clean.
    select.value = defaultValue;

    select.onchange = () => {
      removeAllOfType(this.collection, templateConstraint);
      if (select.value !== defaultValue) {
        try {
          this.collection.addConstraint(new constraintClass(select.value));
          this._clearError();
        } catch (e) {
          select.value = defaultValue;  // Revert: the constraint was not added.
          this._showError(e.message || e);
        }
      } else {
        this._clearError();
      }
    };

    const div = document.createElement('div');
    div.append(label, tooltip, ' ', select);
    container.appendChild(div);

    this._selects.set(templateConstraint.type, {
      element: select,
      constraintClass,
      defaultValue,
    });
  }

  onAddConstraint(c) {
    const select = this._selects.get(c.type);
    // The first arg is the selected value.
    select.element.value = c.args[0];
  }

  onRemoveConstraint(c) {
    const select = this._selects.get(c.type);
    select.element.value = select.defaultValue;
  }

  clear() {
    for (const item of this._selects.values()) {
      item.element.value = item.defaultValue;
    }
  }

  reshape(geometry) {
    for (const item of this._selects.values()) {
      const disabled = !item.constraintClass.isValidForShape(geometry);
      item.element.disabled = disabled;
      item.element.parentElement.classList.toggle('disabled', disabled);
    }
  }

  getConstraintInputElement(constraintClass) {
    for (const item of this._selects.values()) {
      if (item.constraintClass === constraintClass) {
        return item.element;
      }
    }
    return null;
  }
}

// Base class for JavaScript constraint inputs that share the tabbed panel.
class JavaScriptCategoryInput extends ConstraintCategoryInput {
  constructor(collection, inputManager, tabContentId, addButtonName) {
    super(collection);

    this._form = document.getElementById('custom-constraint-input');
    this._panel = document.getElementById('custom-constraint-panel');
    this._tabContent = document.getElementById(tabContentId);
    this._addButtonName = addButtonName;
    this._onSelection([]);  // Set up in disabled state.
    inputManager.addSelectionPreserver(this._form);

    inputManager.onSelection(
      deferUntilAnimationFrame(this._onSelection.bind(this)));

    // Register for focus restoration. Only return a focus target if this
    // specific tab is active and the panel is open.
    inputManager.registerFocusPanel(
      this._tabContent,
      () => this._getFocusTarget());

    this._geometry = null;
    this._inputManager = inputManager;
  }

  reshape(geometry) {
    this._geometry = geometry;
  }

  async _runWithSpinner(task) {
    const btn = this._form[this._addButtonName];
    const spinner = btn.querySelector('.spinner');

    btn.disabled = true;
    if (spinner) spinner.classList.add('active');

    try {
      await task();
    } finally {
      if (spinner) spinner.classList.remove('active');
      this._onSelection(this._inputManager.getSelection());
    }
  }

  _getFocusTarget() {
    const isPanelOpen = this._panel.classList.contains('container-open');
    const isActiveTab = this._tabContent.classList.contains('active');
    const isEnabled = !this._form[this._addButtonName].disabled;
    // Check offsetParent to ensure the element is actually visible.
    const isVisible = this._form[this._addButtonName].offsetParent !== null;

    if (isPanelOpen && isActiveTab && isEnabled && isVisible) {
      return this._form[this._addButtonName];
    }
    return null;
  }

  _onSelection(selection) {
    const hasEnoughCells = selection.length > 1;
    this._tabContent.classList.toggle('disabled', !hasEnoughCells);
    this._form[this._addButtonName].disabled = !hasEnoughCells;

    // Also toggle disabled styling on the panel (but not the fieldset itself
    // so that tab switching and toggles still work).
    this._form.firstElementChild.classList.toggle('disabled', !hasEnoughCells);
  }

  _selectTab() {
    const tabButton = this._panel.querySelector(
      `[data-tab="${this._tabContent.id}"]`);
    tabButton?.click();
    return tabButton;
  }
}

ConstraintCategoryInput.Pairwise = class Pairwise extends JavaScriptCategoryInput {
  constructor(collection, inputManager, userScriptExecutor) {
    super(collection, inputManager, 'custom-pairwise-tab', 'add-pairwise-constraint');
    this._userScriptExecutor = userScriptExecutor;
    this._setUp();
  }

  _setUp() {
    const form = this._form;
    const errorElem = document.getElementById(
      'custom-pairwise-input-error');

    autoSaveField(form, 'pairwise-name');
    autoSaveField(form, 'chain-mode');
    autoSaveField(form, 'function');

    form['add-pairwise-constraint'].onclick = async e => {
      return this._runWithSpinner(async () => {
        const formData = new FormData(form);
        const name = formData.get('pairwise-name');
        const type = formData.get('chain-mode');
        const fnStr = formData.get('function');

        const typeCls = SudokuConstraint[type];

        let key = null;
        try {
          key = await this._userScriptExecutor.compilePairwise(
            type, fnStr, this._geometry.numValues, this._geometry.valueOffset);
        } catch (e) {
          errorElem.textContent = e;
          return false;
        }

        const cells = this._inputManager.getSelection();
        this.collection.addConstraint(new typeCls(key, name, ...cells));
        this._inputManager.setSelection([]);

        return false;
      });
    };
    form['function'].oninput = () => {
      errorElem.textContent = '';
    };
  }

  populateForm(constraint, numValues, valueOffset) {
    // Open panel.
    this._panel.classList.add('container-open');

    // Switch to pairwise tab.
    const tabButton = this._panel.parentElement.querySelector(
      '[data-tab="custom-pairwise-tab"]');
    tabButton?.click();

    // Populate fields.
    this._form['pairwise-name'].value = constraint.name || '';
    this._form['chain-mode'].value = constraint.type;
    this._form['function'].value = binaryKeyToFnString(constraint.key, numValues, valueOffset);
    this._form.dispatchEvent(new Event('change'));
    this._form['function'].focus();
  }

  getConstraintInputElement(constraintClass) {
    if (!this.constructor.constraintClasses().includes(constraintClass)) {
      return null;
    }

    const input = this._form['chain-mode'];
    input.value = constraintClass.name;
    return input;
  }
}

ConstraintCategoryInput.StateMachine = class StateMachine extends JavaScriptCategoryInput {
  constructor(collection, inputManager, userScriptExecutor) {
    super(collection, inputManager, 'state-machine-tab', 'add-state-machine-constraint');
    this._userScriptExecutor = userScriptExecutor;

    this._codeFieldNames = [
      'start-state', 'transition-body', 'accept-body', 'max-depth', 'unified-code'];

    this._splitContainer = document.getElementById('state-machine-split-input');
    this._unifiedContainer = document.getElementById('state-machine-unified-input');

    this._setUp();
  }

  _isUnifiedMode() {
    return this._form['unified-mode'].checked;
  }

  // Convert split field values to unified code.
  _splitToUnified(startExpression, transitionBody, acceptBody, maxDepthExpression) {
    const indent = (s) => s.replace(/^/gm, '  ');
    const maxDepthLine = maxDepthExpression ? `\n\nmaxDepth = ${maxDepthExpression};` : '';
    return `
      startState = ${startExpression};

      function transition(state, value) {
      ${indent(transitionBody)}
      }

      function accept(state) {
      ${indent(acceptBody)}
      }${maxDepthLine}
    `.trim().replace(/^ {6}/gm, '');
  }

  _setUp() {
    const form = this._form;
    const errorElem = document.getElementById(
      'state-machine-input-error');

    autoSaveField(form, 'state-machine-name');
    autoSaveField(form, 'unified-mode');
    for (const fieldName of this._codeFieldNames) {
      autoSaveField(form, fieldName);
    }

    const unifiedModeInput = form['unified-mode'];

    const updateModeDisplay = () => {
      const isUnified = this._isUnifiedMode();
      this._splitContainer.style.display = isUnified ? 'none' : '';
      this._unifiedContainer.style.display = isUnified ? '' : 'none';
    };
    updateModeDisplay();

    // Handle mode toggle.
    unifiedModeInput.addEventListener('change', async () => {
      const isUnified = this._isUnifiedMode();
      updateModeDisplay();

      // Sync content when switching modes.
      try {
        if (isUnified) {
          // Split → Unified: just template the text directly.
          form['unified-code'].value = this._splitToUnified(
            form['start-state'].value,
            form['transition-body'].value,
            form['accept-body'].value,
            form['max-depth'].value);
        } else {
          // Unified → Split: parse then extract.
          const { startExpression, transitionBody, acceptBody, maxDepthExpression } =
            await this._userScriptExecutor.convertUnifiedToSplit(
              form['unified-code'].value);
          form['start-state'].value = startExpression;
          form['transition-body'].value = transitionBody;
          form['accept-body'].value = acceptBody;
          form['max-depth'].value = maxDepthExpression;
        }
      } catch (e) {
        // If parsing fails, keep existing values.
      }
      errorElem.textContent = '';
    });

    form['add-state-machine-constraint'].onclick = async _ => {
      return this._runWithSpinner(async () => {
        const formData = new FormData(form);
        const name = formData.get('state-machine-name');

        try {
          const isUnified = this._isUnifiedMode();
          const spec = isUnified
            ? formData.get('unified-code')
            : {
              startExpression: formData.get('start-state'),
              transitionBody: formData.get('transition-body'),
              acceptBody: formData.get('accept-body'),
              maxDepthExpression: formData.get('max-depth'),
            };

          const geometry = this._geometry || CellGeometry.newDefault();
          const segments = this._inputManager.getSelectionSegments();
          const numCells = segments.reduce((n, s) => n + s.length, 0);
          const encodedNFA = await this._userScriptExecutor.compileStateMachine(
            spec, geometry.numValues, numCells, isUnified, geometry.valueOffset,
            segments.length > 1);

          this.collection.addConstraint(new SudokuConstraint.NFA(
            encodedNFA, name, ...segments));
          this._inputManager.setSelection([]);
        } catch (err) {
          errorElem.textContent = err.message || err;
          if (err.helpUrl) {
            const link = Object.assign(document.createElement('a'), {
              href: err.helpUrl,
              textContent: err.helpText || 'Help',
            });
            errorElem.append(' ', link);
          }
        }

        return false;
      });
    };

    // Clear error on input for all fields.
    for (const fieldName of this._codeFieldNames) {
      form[fieldName].addEventListener(
        'input', () => errorElem.textContent = '');
    }
  }

  populateForm(constraint, numValues) {
    // Open the Custom JavaScript Constraints panel.
    this._panel.classList.add('container-open');

    // Switch to the State Machine tab.
    const tabButton = this._panel.parentElement.querySelector(
      '[data-tab="state-machine-tab"]');
    tabButton?.click();

    // Populate name field.
    this._form['state-machine-name'].value = constraint.name || '';

    // Switch to unified mode to show the generated code.
    this._form['unified-mode'].checked = true;
    this._form['unified-mode'].dispatchEvent(new Event('change'));

    // Convert the encoded NFA back to JavaScript and populate unified mode.
    const jsSpec = encodedNFAToJsSpec(
      constraint.encodedNFA, this._geometry.valueOffset, this._geometry.numValues);
    this._form['unified-code'].value = jsSpec;
    this._form.dispatchEvent(new Event('change'));
    this._form['unified-code'].focus();
  }

  getConstraintInputElement(constraintClass) {
    if (!this.constructor.constraintClasses().includes(constraintClass)) {
      return null;
    }

    return this._selectTab();
  }
}


class MultiValueInputPanel {
  constructor(inputManager, onChange, givenLookup) {
    this._form = document.getElementById('multi-value-cell-input');
    this._collapsibleContainer = new CollapsibleContainer(
      this._form.firstElementChild,
      /* defaultOpen= */ false).allowInComposite();

    this._inputManager = inputManager;

    inputManager.addSelectionPreserver(this._form);
    this.updateFromCells = deferUntilAnimationFrame(
      this.updateFromCells.bind(this));
    inputManager.onSelection(
      this.updateFromCells.bind(this));

    this._onChange = onChange;
    this._givenLookup = givenLookup;
    this._allValues = [];

    this._setUp();
  }

  updateFromCells(selection) {
    toggleDisabled(this._collapsibleContainer.element(), selection.length === 0);
    if (selection.length) {
      const values = this._givenLookup(selection[0]);
      this._updateForm(
        values.length ? values : this._allValues);
    } else {
      this._updateForm([]);
    }
  };

  reshape(geometry) {
    clearDOMNode(this._inputContainer);
    this._valueButtons = [];

    this._allValues = geometry.allValues();

    for (let i = 0; i < this._allValues.length; i++) {
      const label = document.createElement('label');
      label.classList.add('multi-value-input-option');
      const input = document.createElement('input');
      input.setAttribute('type', 'checkbox');
      label.appendChild(input);
      const span = document.createElement('span');
      span.classList.add('button');
      span.appendChild(document.createTextNode(this._allValues[i]));
      label.appendChild(span);
      this._inputContainer.appendChild(label);
      this._valueButtons.push(input);
    }

    const numbersPerLine = Math.ceil(Math.sqrt(geometry.numValues));
    this._inputContainer.style.setProperty(
      'grid-template-columns', `repeat(${numbersPerLine}, 1fr)`);
  }

  _setUp() {
    const form = this._form;
    form.onchange = () => {
      const selection = this._inputManager.getSelection();
      if (selection.length === 0) return;

      this._onChange(selection, this._getCheckedValues());
    };

    const collapsibleBody = this._collapsibleContainer.bodyElement();

    this._inputContainer = document.createElement('div');
    collapsibleBody.append(this._inputContainer);
    this._valueButtons = [];

    collapsibleBody.append(document.createElement('hr'));

    const buttonContainer = document.createElement('div');
    buttonContainer.style.setProperty(
      'grid-template-columns', `repeat(2, 1fr)`);
    collapsibleBody.append(buttonContainer);
    const addButton = (text, valueFilter) => {
      const button = document.createElement('button');
      button.textContent = text;
      button.onclick = () => {
        this._updateForm(this._allValues.filter(valueFilter));
        this._form.dispatchEvent(new Event('change'));
        return false;
      }
      button.classList.add('multi-value-input-control');
      buttonContainer.append(button);
    };

    addButton('None', _ => false);
    addButton('All', _ => true);
    addButton('Odd', v => v % 2 === 1);
    addButton('Even', v => v % 2 === 0);
  }

  _getCheckedValues() {
    const numValues = this._allValues.length;
    const setValues = [];
    for (let i = 0; i < numValues; i++) {
      if (this._valueButtons[i].checked) {
        setValues.push(this._allValues[i]);
      }
    }
    if (setValues.length === numValues) return [];
    return setValues;
  }

  _updateForm(values) {
    const base = this._allValues[0];
    for (let i = 0; i < this._allValues.length; i++) {
      this._valueButtons[i].checked = false;
    }
    for (const value of values) {
      const elem = this._valueButtons[value - base];
      if (elem) elem.checked = true;
    }
  }
}

const removeAllOfType = (collection, constraint) => {
  // We need to remove the exact constraint objects (not necessarily
  // the constraint we store ourselves).
  for (const uniquenessKey of constraint.uniquenessKeys()) {
    for (const c of collection.getConstraintsByKey(uniquenessKey)) {
      if (c.type === constraint.type) {
        collection.removeConstraint(c);
      }
    }
  }
};
