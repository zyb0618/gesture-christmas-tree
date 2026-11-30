// Split-Screen Composite Video Recorder
// Combines the mirrored webcam + white hand skeleton (top) and 3D ASCII Christmas tree (bottom)
// into a clean 9:16 (720x1280) or 16:9 (1280x720) downloadable video with festive audio!

import { drawVideoHandSkeleton } from './handTracker.js';

export class SplitVideoRecorder {
  constructor({ videoEl, getHands, treeCanvas, wishCanvas = null, audioEngine, onStateChange }) {
    this.videoEl = videoEl;
    this.getHands = getHands;
    this.treeCanvas = treeCanvas;
    this.wishCanvas = wishCanvas;
    this.audioEngine = audioEngine;
    this.onStateChange = onStateChange || (() => {});

    this.compCanvas = document.createElement('canvas');
    this.compCtx = this.compCanvas.getContext('2d', { alpha: false });
    this.mediaRecorder = null;
    this.chunks = [];
    this.recording = false;
    this.startTime = 0;
  }

  drawMirroredVideoCover(ctx, video, x, y, w, h) {
    if (!video || video.readyState < 2 || !video.videoWidth) {
      ctx.fillStyle = '#1f2026';
      ctx.fillRect(x, y, w, h);
      return;
    }
    const vAspect = video.videoWidth / video.videoHeight;
    const tAspect = w / h;
    let sx = 0;
    let sy = 0;
    let sw = video.videoWidth;
    let sh = video.videoHeight;

    if (vAspect > tAspect) {
      sw = video.videoHeight * tAspect;
      sx = (video.videoWidth - sw) * 0.5;
    } else {
      sh = video.videoWidth / tAspect;
      sy = (video.videoHeight - sh) * 0.5;
    }

    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    ctx.translate(x + w, y);
    ctx.scale(-1, 1);
    ctx.drawImage(video, sx, sy, sw, sh, 0, 0, w, h);
    ctx.restore();
  }

  renderCompositeFrame(layoutMode) {
    if (!this.recording) return;

    const ctx = this.compCtx;
    const cw = this.compCanvas.width;
    const ch = this.compCanvas.height;
    const hands = this.getHands();

    ctx.fillStyle = '#16171b';
    ctx.fillRect(0, 0, cw, ch);

    if (layoutMode === 'wide') {
      // Left 42% webcam + skeleton, Right 58% tree
      const leftW = Math.floor(cw * 0.42);
      this.drawMirroredVideoCover(ctx, this.videoEl, 0, 0, leftW, ch);
      if (hands && hands.length > 0) {
        drawVideoHandSkeleton(ctx, hands, this.videoEl.videoWidth, this.videoEl.videoHeight, leftW, ch, 1.5);
      }
      ctx.drawImage(this.treeCanvas, leftW, 0, cw - leftW, ch);
      if (this.wishCanvas) ctx.drawImage(this.wishCanvas, leftW, 0, cw - leftW, ch);
    } else {
      // Exact 1:2 vertical split matching reference video (top 33.3% webcam, bottom 66.7% ASCII tree)
      const topH = Math.floor(ch / 3);
      this.drawMirroredVideoCover(ctx, this.videoEl, 0, 0, cw, topH);
      if (hands && hands.length > 0) {
        drawVideoHandSkeleton(ctx, hands, this.videoEl.videoWidth, this.videoEl.videoHeight, cw, topH, 1.5);
      }
      ctx.drawImage(this.treeCanvas, 0, topH, cw, ch - topH);
      if (this.wishCanvas) ctx.drawImage(this.wishCanvas, 0, topH, cw, ch - topH);
    }
  }

  start(layoutMode = 'portrait') {
    if (this.recording) return;

    if (layoutMode === 'wide') {
      this.compCanvas.width = 1280;
      this.compCanvas.height = 720;
    } else {
      this.compCanvas.width = 720;
      this.compCanvas.height = 1280;
    }

    this.audioEngine.ensureContext();
    const canvasStream = this.compCanvas.captureStream(30);
    const audioTracks = this.audioEngine.getRecordingAudioTracks();
    audioTracks.forEach((track) => canvasStream.addTrack(track));

    const mimeCandidates = [
      'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      'video/mp4',
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm'
    ];
    let mimeType = '';
    for (const candidate of mimeCandidates) {
      if (window.MediaRecorder && MediaRecorder.isTypeSupported(candidate)) {
        mimeType = candidate;
        break;
      }
    }

    this.chunks = [];
    this.mediaRecorder = new MediaRecorder(
      canvasStream,
      mimeType ? { mimeType, videoBitsPerSecond: 6_000_000 } : { videoBitsPerSecond: 6_000_000 }
    );

    this.mediaRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) {
        this.chunks.push(e.data);
      }
    };

    this.mediaRecorder.onstop = () => {
      const finalMime = this.mediaRecorder.mimeType || 'video/webm';
      const ext = finalMime.includes('mp4') ? 'mp4' : 'webm';
      const blob = new Blob(this.chunks, { type: finalMime });
      const url = URL.createObjectURL(blob);

      const a = document.createElement('a');
      a.href = url;
      a.download = `gesture-christmas-tree-${Date.now()}.${ext}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    };

    this.recording = true;
    this.startTime = performance.now();
    this.mediaRecorder.start(250);
    this.onStateChange(true);
  }

  stop() {
    if (!this.recording || !this.mediaRecorder) return;
    this.recording = false;
    this.mediaRecorder.stop();
    this.onStateChange(false);
  }

  toggle(layoutMode) {
    if (this.recording) {
      this.stop();
    } else {
      this.start(layoutMode);
    }
  }
}
