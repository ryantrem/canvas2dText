// Splits the benchmark grid across an NxN arrangement of canvases.
//
// The point of the feature is to measure what using several canvases costs, so the
// split has to be free of visual side effects: tiles are cell-aligned (no cell ever
// straddles a boundary) and laid out with no gap, which makes the composite
// pixel-identical to the single 2400x560 canvas it replaces.

export const COLUMNS = 30;
export const ROWS = 28;
export const COLUMN_WIDTH = 80;
export const ROW_HEIGHT = 20;
export const CELL_COUNT = COLUMNS * ROWS;
export const GRID_WIDTH = COLUMNS * COLUMN_WIDTH;
export const GRID_HEIGHT = ROWS * ROW_HEIGHT;

export const CANVAS_GRID_DIVISIONS = [1, 2, 3];

// 28 rows do not divide by 3, so the remainder lands on the leading tiles: the tiles
// end up 10/9/9 rows tall rather than the grid losing a row.
function splitEvenly(total, parts) {
    const base = Math.floor(total / parts);
    const remainder = total % parts;
    const counts = new Array(parts);
    for (let i = 0; i < parts; i++) {
        counts[i] = base + (i < remainder ? 1 : 0);
    }
    return counts;
}

/**
 * Describe every tile of a divisions x divisions split, in row-major tile order.
 * `x`/`y` are the tile's pixel offset inside the full grid, which is what renderers
 * subtract to turn a global cell position into a tile-local one.
 */
export function computeTiles(divisions) {
    if (!CANVAS_GRID_DIVISIONS.includes(divisions)) {
        throw new Error(`Unsupported canvas grid division: ${divisions}`);
    }
    const columnCounts = splitEvenly(COLUMNS, divisions);
    const rowCounts = splitEvenly(ROWS, divisions);
    const tiles = [];
    let y = 0;
    let row0 = 0;
    for (let tileRow = 0; tileRow < divisions; tileRow++) {
        let x = 0;
        let column0 = 0;
        for (let tileColumn = 0; tileColumn < divisions; tileColumn++) {
            const columnCount = columnCounts[tileColumn];
            const rowCount = rowCounts[tileRow];
            tiles.push({
                index: tiles.length,
                tileColumn,
                tileRow,
                column0,
                columnCount,
                row0,
                rowCount,
                x,
                y,
                width: columnCount * COLUMN_WIDTH,
                height: rowCount * ROW_HEIGHT,
            });
            x += columnCount * COLUMN_WIDTH;
            column0 += columnCount;
        }
        y += rowCounts[tileRow] * ROW_HEIGHT;
        row0 += rowCounts[tileRow];
    }
    return tiles;
}

/**
 * Map every cell to the tile that owns it. `cellsOf[t]` lists a tile's cells in
 * row-major order within the tile, which is the order its renderer builds data in,
 * and `localOf` gives a cell's position in that list.
 */
export function buildCellMap(tiles) {
    const tileOf = new Int32Array(CELL_COUNT);
    const localOf = new Int32Array(CELL_COUNT);
    const cellsOf = tiles.map(() => []);
    for (const tile of tiles) {
        const cells = cellsOf[tile.index];
        for (let row = 0; row < tile.rowCount; row++) {
            for (let column = 0; column < tile.columnCount; column++) {
                const cell = (tile.row0 + row) * COLUMNS + (tile.column0 + column);
                tileOf[cell] = tile.index;
                localOf[cell] = cells.length;
                cells.push(cell);
            }
        }
    }
    return { tileOf, localOf, cellsOf };
}

/** Size the container's CSS grid so the tiles butt up against each other exactly. */
export function applyGridTemplate(container, tiles) {
    const divisions = Math.round(Math.sqrt(tiles.length));
    const columnWidths = [];
    const rowHeights = [];
    for (let i = 0; i < divisions; i++) {
        columnWidths.push(`${tiles[i].width}px`);
        rowHeights.push(`${tiles[i * divisions].height}px`);
    }
    container.style.gridTemplateColumns = columnWidths.join(" ");
    container.style.gridTemplateRows = rowHeights.join(" ");
}

/**
 * Populate `container` with one canvas per tile. Canvases are always recreated because
 * a canvas cannot be handed a second rendering context of a different type, and the
 * callers that reuse contexts across runs cache the returned array themselves.
 */
export function createTileCanvases(container, tiles) {
    applyGridTemplate(container, tiles);
    const canvases = tiles.map((tile) => {
        const canvas = document.createElement("canvas");
        canvas.width = tile.width;
        canvas.height = tile.height;
        canvas.dataset.tile = String(tile.index);
        return canvas;
    });
    container.replaceChildren(...canvases);
    return canvases;
}
