import Text from "https://esm.sh/gl-text";


let glText;
let gl;
const FONT = '10px OpenSans, monospace';

function init(canvas) {
    gl = canvas.getContext('webgl');
    glText = new Text(gl);

    // prepare atlas of glyphs
    const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.,!? _:"; // Supported chars
    glText.update({ 
        text: chars, 
        font: FONT,
        kerning: false
    });
}

function renderGrid(char) {
    clearCanvas(gl);

    const positions = [];
    const cells = [];

    for (let i = 0; i < 30; i++) {
        for (let j = 0; j < 28; j++) {
            const cellText = `${char}: ${i}_${27-j}`;
            cells.push(cellText);

            const position = [i * 80, j * 20];
            positions.push(position);
        }
    }

    glText.update({
        position: positions,
        text: cells,
        font: FONT,
        kerning: false,
    });

    glText.render();
}

function clearCanvas(gl) {
    // Set the clear color to black, fully opaque
    gl.clearColor(1.0, 1.0, 1.0, 1.0);
    // Clear the color buffer with specified clear color
    gl.clear(gl.COLOR_BUFFER_BIT);
}

export default { init, renderGrid };