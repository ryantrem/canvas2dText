// render parts of the grid on multiple web workers and transfer imagebitmap objects to the main thread to for drawing
const numWorkers = 2;
const workers = [];
let targetCtx;

function init(canvas) {
    targetCtx = canvas.getContext("2d");
    if(workers.length > 0) {
        return;
    }

    // create 4 web workers
    for(let i = 0; i < numWorkers; i++) {
        workers[i] = new Worker("worker.js", { name: `worker-${i}/${numWorkers}` });
    }
}

async function renderGrid(cellTexts) {
    for(let i = 0; i < numWorkers; i++) {
        const rows = 28 / numWorkers;
        workers[i].postMessage({ cellTexts, x: 0, y: i * rows, rows });
    }

    // handle message from worker
    const promises = [];
    workers.forEach((worker) => {
        const promise = new Promise((resolve, reject) => {
            worker.onmessage = (e) => {
                const { error, x, y, imageBitmap } = e.data;
                if (error) {
                    reject(new Error(`Worker text rendering failed: ${error}`));
                    return;
                }
                targetCtx.drawImage(imageBitmap, x * 80, y * 20);
                resolve();
            }
        });

        promises.push(promise);
    });

    await Promise.all(promises);
}

export default { init, renderGrid };