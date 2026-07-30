const webGlTrackers = new WeakMap();
const trackedGpuDevices = new WeakMap();
const trackedGpuQueues = new WeakMap();
const trackedGpuBuffers = new WeakMap();
const trackedGpuTextures = new WeakMap();

let webGpuHooksInstalled = false;

function replaceAllocation(allocations, resource, bytes, tracker) {
    const previousBytes = allocations.get(resource) ?? 0;
    allocations.set(resource, bytes);
    tracker.adjust(bytes - previousBytes);
}

function releaseAllocation(allocations, resource, tracker) {
    const bytes = allocations.get(resource);
    if (bytes === undefined) {
        return;
    }
    allocations.delete(resource);
    tracker.adjust(-bytes);
}

function createTracker() {
    let estimatedBytes = 0;
    let uploadedBytes = 0;
    return {
        adjust(delta) {
            estimatedBytes += delta;
        },
        addUploadedBytes(bytes) {
            uploadedBytes += bytes;
        },
        getEstimatedBytes() {
            return estimatedBytes;
        },
        getUploadedBytes() {
            return uploadedBytes;
        },
    };
}

function getBufferDataSize(dataOrSize) {
    if (typeof dataOrSize === "number") {
        return dataOrSize;
    }
    return dataOrSize?.byteLength ?? 0;
}

function getWebGlChannelCount(gl, format) {
    switch (format) {
        case gl.ALPHA:
        case gl.LUMINANCE:
        case gl.RED:
            return 1;
        case gl.LUMINANCE_ALPHA:
        case gl.RG:
            return 2;
        case gl.RGB:
            return 3;
        case gl.RGBA:
            return 4;
        default:
            return 4;
    }
}

function getWebGlBytesPerPixel(gl, format, type) {
    switch (type) {
        case gl.UNSIGNED_SHORT_4_4_4_4:
        case gl.UNSIGNED_SHORT_5_5_5_1:
        case gl.UNSIGNED_SHORT_5_6_5:
            return 2;
        case gl.UNSIGNED_INT_24_8:
            return 4;
        default:
            break;
    }

    let bytesPerChannel = 1;
    if (type === gl.FLOAT) {
        bytesPerChannel = 4;
    } else if (type === gl.HALF_FLOAT) {
        bytesPerChannel = 2;
    }
    return getWebGlChannelCount(gl, format) * bytesPerChannel;
}

function getTextureBindingTarget(gl, target) {
    if (target >= gl.TEXTURE_CUBE_MAP_POSITIVE_X && target <= gl.TEXTURE_CUBE_MAP_NEGATIVE_Z) {
        return gl.TEXTURE_CUBE_MAP;
    }
    return target;
}

export function trackWebGlAllocations(gl) {
    const existingTracker = webGlTrackers.get(gl);
    if (existingTracker) {
        return existingTracker;
    }

    const tracker = createTracker();
    const bufferAllocations = new WeakMap();
    const textureAllocations = new WeakMap();
    const renderbufferAllocations = new WeakMap();
    const boundBuffers = new Map();
    const boundTextures = new Map();
    let activeTextureUnit = gl.TEXTURE0;
    let boundRenderbuffer = null;

    const originalBindBuffer = gl.bindBuffer.bind(gl);
    gl.bindBuffer = (target, buffer) => {
        boundBuffers.set(target, buffer);
        return originalBindBuffer(target, buffer);
    };

    const originalBufferData = gl.bufferData.bind(gl);
    gl.bufferData = (target, dataOrSize, ...args) => {
        const result = originalBufferData(target, dataOrSize, ...args);
        const buffer = boundBuffers.get(target);
        if (buffer) {
            replaceAllocation(bufferAllocations, buffer, getBufferDataSize(dataOrSize), tracker);
            if (typeof dataOrSize !== "number" && dataOrSize) {
                tracker.addUploadedBytes(getBufferDataSize(dataOrSize));
            }
        }
        return result;
    };

    const originalBufferSubData = gl.bufferSubData.bind(gl);
    gl.bufferSubData = (...args) => {
        const result = originalBufferSubData(...args);
        const [target, , data, sourceOffset = 0, length] = args;
        if (boundBuffers.get(target) && data) {
            const elementBytes = data.BYTES_PER_ELEMENT ?? 1;
            const availableBytes = Math.max(0, data.byteLength - sourceOffset * elementBytes);
            tracker.addUploadedBytes(length === undefined ? availableBytes : Math.min(availableBytes, length * elementBytes));
        }
        return result;
    };

    const originalDeleteBuffer = gl.deleteBuffer.bind(gl);
    gl.deleteBuffer = (buffer) => {
        releaseAllocation(bufferAllocations, buffer, tracker);
        return originalDeleteBuffer(buffer);
    };

    const originalActiveTexture = gl.activeTexture.bind(gl);
    gl.activeTexture = (textureUnit) => {
        activeTextureUnit = textureUnit;
        return originalActiveTexture(textureUnit);
    };

    const originalBindTexture = gl.bindTexture.bind(gl);
    gl.bindTexture = (target, texture) => {
        boundTextures.set(`${activeTextureUnit}:${target}`, texture);
        return originalBindTexture(target, texture);
    };

    const originalTexImage2D = gl.texImage2D.bind(gl);
    gl.texImage2D = (...args) => {
        const result = originalTexImage2D(...args);
        const [target, level, internalFormat] = args;
        const bindingTarget = getTextureBindingTarget(gl, target);
        const texture = boundTextures.get(`${activeTextureUnit}:${bindingTarget}`);
        if (!texture) {
            return result;
        }

        let width;
        let height;
        let format;
        let type;
        if (args.length >= 9) {
            width = args[3];
            height = args[4];
            format = args[6];
            type = args[7];
        } else {
            format = args[3];
            type = args[4];
            const source = args[5];
            width = source?.videoWidth ?? source?.displayWidth ?? source?.width ?? 0;
            height = source?.videoHeight ?? source?.displayHeight ?? source?.height ?? 0;
        }

        const levelKey = `${target}:${level}`;
        let levels = textureAllocations.get(texture);
        if (!levels) {
            levels = new Map();
            textureAllocations.set(texture, levels);
        }
        const previousBytes = levels.get(levelKey) ?? 0;
        const bytes = width * height * getWebGlBytesPerPixel(gl, format ?? internalFormat, type);
        levels.set(levelKey, bytes);
        tracker.adjust(bytes - previousBytes);
        const pixels = args.length >= 9 ? args[8] : args[5];
        if (pixels) {
            tracker.addUploadedBytes(bytes);
        }
        return result;
    };

    const originalTexSubImage2D = gl.texSubImage2D.bind(gl);
    gl.texSubImage2D = (...args) => {
        const result = originalTexSubImage2D(...args);
        const target = args[0];
        const bindingTarget = getTextureBindingTarget(gl, target);
        if (!boundTextures.get(`${activeTextureUnit}:${bindingTarget}`)) {
            return result;
        }

        let width;
        let height;
        let format;
        let type;
        let pixels;
        if (args.length >= 9) {
            width = args[4];
            height = args[5];
            format = args[6];
            type = args[7];
            pixels = args[8];
        } else {
            format = args[4];
            type = args[5];
            pixels = args[6];
            width = pixels?.videoWidth ?? pixels?.displayWidth ?? pixels?.width ?? 0;
            height = pixels?.videoHeight ?? pixels?.displayHeight ?? pixels?.height ?? 0;
        }
        if (pixels) {
            tracker.addUploadedBytes(width * height * getWebGlBytesPerPixel(gl, format, type));
        }
        return result;
    };

    const originalDeleteTexture = gl.deleteTexture.bind(gl);
    gl.deleteTexture = (texture) => {
        const levels = textureAllocations.get(texture);
        if (levels) {
            for (const bytes of levels.values()) {
                tracker.adjust(-bytes);
            }
            textureAllocations.delete(texture);
        }
        return originalDeleteTexture(texture);
    };

    const originalBindRenderbuffer = gl.bindRenderbuffer.bind(gl);
    gl.bindRenderbuffer = (target, renderbuffer) => {
        boundRenderbuffer = renderbuffer;
        return originalBindRenderbuffer(target, renderbuffer);
    };

    const originalRenderbufferStorage = gl.renderbufferStorage.bind(gl);
    gl.renderbufferStorage = (target, internalFormat, width, height) => {
        const result = originalRenderbufferStorage(target, internalFormat, width, height);
        if (boundRenderbuffer) {
            replaceAllocation(renderbufferAllocations, boundRenderbuffer, width * height * 4, tracker);
        }
        return result;
    };

    const originalDeleteRenderbuffer = gl.deleteRenderbuffer.bind(gl);
    gl.deleteRenderbuffer = (renderbuffer) => {
        releaseAllocation(renderbufferAllocations, renderbuffer, tracker);
        return originalDeleteRenderbuffer(renderbuffer);
    };

    webGlTrackers.set(gl, tracker);
    return tracker;
}

const webGpuFormatBlocks = {
    r8unorm: [1, 1, 1],
    r8snorm: [1, 1, 1],
    r8uint: [1, 1, 1],
    r8sint: [1, 1, 1],
    rg8unorm: [1, 1, 2],
    rg8snorm: [1, 1, 2],
    rg8uint: [1, 1, 2],
    rg8sint: [1, 1, 2],
    rgba8unorm: [1, 1, 4],
    "rgba8unorm-srgb": [1, 1, 4],
    rgba8snorm: [1, 1, 4],
    rgba8uint: [1, 1, 4],
    rgba8sint: [1, 1, 4],
    bgra8unorm: [1, 1, 4],
    "bgra8unorm-srgb": [1, 1, 4],
    r16uint: [1, 1, 2],
    r16sint: [1, 1, 2],
    r16float: [1, 1, 2],
    rg16uint: [1, 1, 4],
    rg16sint: [1, 1, 4],
    rg16float: [1, 1, 4],
    rgba16uint: [1, 1, 8],
    rgba16sint: [1, 1, 8],
    rgba16float: [1, 1, 8],
    r32uint: [1, 1, 4],
    r32sint: [1, 1, 4],
    r32float: [1, 1, 4],
    rg32uint: [1, 1, 8],
    rg32sint: [1, 1, 8],
    rg32float: [1, 1, 8],
    rgba32uint: [1, 1, 16],
    rgba32sint: [1, 1, 16],
    rgba32float: [1, 1, 16],
    rgb10a2uint: [1, 1, 4],
    rgb10a2unorm: [1, 1, 4],
    rg11b10ufloat: [1, 1, 4],
    rgb9e5ufloat: [1, 1, 4],
    stencil8: [1, 1, 1],
    depth16unorm: [1, 1, 2],
    depth24plus: [1, 1, 4],
    "depth24plus-stencil8": [1, 1, 4],
    depth32float: [1, 1, 4],
    "depth32float-stencil8": [1, 1, 8],
    "bc1-rgba-unorm": [4, 4, 8],
    "bc1-rgba-unorm-srgb": [4, 4, 8],
    "bc2-rgba-unorm": [4, 4, 16],
    "bc2-rgba-unorm-srgb": [4, 4, 16],
    "bc3-rgba-unorm": [4, 4, 16],
    "bc3-rgba-unorm-srgb": [4, 4, 16],
    "bc4-r-unorm": [4, 4, 8],
    "bc4-r-snorm": [4, 4, 8],
    "bc5-rg-unorm": [4, 4, 16],
    "bc5-rg-snorm": [4, 4, 16],
    "bc6h-rgb-ufloat": [4, 4, 16],
    "bc6h-rgb-float": [4, 4, 16],
    "bc7-rgba-unorm": [4, 4, 16],
    "bc7-rgba-unorm-srgb": [4, 4, 16],
};

function getExtent(size) {
    if (typeof size === "number") {
        return [size, 1, 1];
    }
    if (Array.isArray(size)) {
        return [size[0], size[1] ?? 1, size[2] ?? 1];
    }
    return [size.width, size.height ?? 1, size.depthOrArrayLayers ?? 1];
}

function estimateWebGpuTextureBytes(descriptor) {
    const [blockWidth, blockHeight, bytesPerBlock] = webGpuFormatBlocks[descriptor.format] ?? [1, 1, 4];
    const [width, height, depthOrLayers] = getExtent(descriptor.size);
    const mipLevelCount = descriptor.mipLevelCount ?? 1;
    const sampleCount = descriptor.sampleCount ?? 1;
    const is3d = descriptor.dimension === "3d";
    let bytes = 0;

    for (let level = 0; level < mipLevelCount; level++) {
        const levelWidth = Math.max(1, width >> level);
        const levelHeight = Math.max(1, height >> level);
        const levelDepth = is3d ? Math.max(1, depthOrLayers >> level) : depthOrLayers;
        const blocksWide = Math.ceil(levelWidth / blockWidth);
        const blocksHigh = Math.ceil(levelHeight / blockHeight);
        bytes += blocksWide * blocksHigh * levelDepth * bytesPerBlock * sampleCount;
    }
    return bytes;
}

function estimateWebGpuTextureUploadBytes(descriptor, size) {
    const [blockWidth, blockHeight, bytesPerBlock] = webGpuFormatBlocks[descriptor.format] ?? [1, 1, 4];
    const [width, height, depthOrLayers] = getExtent(size);
    return Math.ceil(width / blockWidth) * Math.ceil(height / blockHeight) * depthOrLayers * bytesPerBlock;
}

function installWebGpuHooks() {
    if (webGpuHooksInstalled) {
        return;
    }
    if (!globalThis.GPUDevice || !globalThis.GPUQueue || !globalThis.GPUBuffer || !globalThis.GPUTexture) {
        throw new Error("WebGPU allocation tracking is unavailable in this browser");
    }

    const originalCreateBuffer = GPUDevice.prototype.createBuffer;
    GPUDevice.prototype.createBuffer = function(descriptor) {
        const buffer = originalCreateBuffer.call(this, descriptor);
        const tracker = trackedGpuDevices.get(this);
        if (tracker) {
            const bytes = Number(descriptor.size);
            trackedGpuBuffers.set(buffer, { bytes, tracker });
            tracker.adjust(bytes);
        }
        return buffer;
    };

    const originalCreateTexture = GPUDevice.prototype.createTexture;
    GPUDevice.prototype.createTexture = function(descriptor) {
        const texture = originalCreateTexture.call(this, descriptor);
        const tracker = trackedGpuDevices.get(this);
        if (tracker) {
            const bytes = estimateWebGpuTextureBytes(descriptor);
            trackedGpuTextures.set(texture, { bytes, tracker, descriptor });
            tracker.adjust(bytes);
        }
        return texture;
    };

    const originalWriteBuffer = GPUQueue.prototype.writeBuffer;
    GPUQueue.prototype.writeBuffer = function(...args) {
        const result = originalWriteBuffer.apply(this, args);
        const [buffer, , data, dataOffset = 0, size] = args;
        const allocation = trackedGpuBuffers.get(buffer);
        const tracker = trackedGpuQueues.get(this);
        if (allocation?.tracker === tracker) {
            const availableBytes = Math.max(0, data.byteLength - dataOffset);
            allocation.tracker.addUploadedBytes(size === undefined ? availableBytes : Math.min(availableBytes, size));
        }
        return result;
    };

    const originalWriteTexture = GPUQueue.prototype.writeTexture;
    GPUQueue.prototype.writeTexture = function(...args) {
        const result = originalWriteTexture.apply(this, args);
        const [destination, , , size] = args;
        const allocation = trackedGpuTextures.get(destination.texture);
        const tracker = trackedGpuQueues.get(this);
        if (allocation?.tracker === tracker) {
            allocation.tracker.addUploadedBytes(estimateWebGpuTextureUploadBytes(allocation.descriptor, size));
        }
        return result;
    };

    const originalDestroyBuffer = GPUBuffer.prototype.destroy;
    GPUBuffer.prototype.destroy = function() {
        const allocation = trackedGpuBuffers.get(this);
        if (allocation) {
            allocation.tracker.adjust(-allocation.bytes);
            trackedGpuBuffers.delete(this);
        }
        return originalDestroyBuffer.call(this);
    };

    const originalDestroyTexture = GPUTexture.prototype.destroy;
    GPUTexture.prototype.destroy = function() {
        const allocation = trackedGpuTextures.get(this);
        if (allocation) {
            allocation.tracker.adjust(-allocation.bytes);
            trackedGpuTextures.delete(this);
        }
        return originalDestroyTexture.call(this);
    };

    webGpuHooksInstalled = true;
}

export function trackNextWebGpuDevice() {
    installWebGpuHooks();
    if (!globalThis.GPUAdapter) {
        throw new Error("WebGPU adapter tracking is unavailable in this browser");
    }

    const tracker = createTracker();
    const adapterPrototype = GPUAdapter.prototype;
    const originalRequestDevice = adapterPrototype.requestDevice;
    let intercepting = true;

    async function requestTrackedDevice(...args) {
        try {
            const device = await originalRequestDevice.apply(this, args);
            trackedGpuDevices.set(device, tracker);
            trackedGpuQueues.set(device.queue, tracker);
            return device;
        } finally {
            if (adapterPrototype.requestDevice === requestTrackedDevice) {
                adapterPrototype.requestDevice = originalRequestDevice;
            }
            intercepting = false;
        }
    }

    adapterPrototype.requestDevice = requestTrackedDevice;
    return {
        getEstimatedBytes: tracker.getEstimatedBytes,
        getUploadedBytes: tracker.getUploadedBytes,
        stopIntercepting() {
            if (intercepting && adapterPrototype.requestDevice === requestTrackedDevice) {
                adapterPrototype.requestDevice = originalRequestDevice;
                intercepting = false;
            }
        },
    };
}
