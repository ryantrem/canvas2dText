const numWorkers = self.name.split('/')[1];
const currentWorker = Number.parseInt(self.name.substring(self.name.indexOf('-')+1, self.name.indexOf('/'))); 
const gridRows = 28;
const canvas = new OffscreenCanvas(2400, 560 / numWorkers);
const ctx = canvas.getContext('2d');
const fontReady = new FontFace("OpenSans", "url('./OpenSans-Regular.ttf')")
    .load()
    .then((font) => self.fonts.add(font));

// log the worker name
console.log(self.name, currentWorker, numWorkers);

// handle message - render part of the grid
onmessage = async (e) => {
    const { cellTexts, x, y, rows } = e.data;

    try {
        await fontReady;

        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.font = "10px OpenSans, monospace";
        ctx.fillStyle = ["black", "green", "blue", "red"][currentWorker];

        for(let i = y; i < rows+y; i++) {
            for (let j = 0; j < 30; j++) {
                ctx.fillText(cellTexts[(x + j) * gridRows + i], (x+j) * 80, (i-y) * 20 + 12);
            }
        }

        const imageBitmap = canvas.transferToImageBitmap();
        postMessage({ x, y, imageBitmap }, [imageBitmap]);
    } catch (error) {
        postMessage({ error: error instanceof Error ? error.message : String(error) });
    }
}
