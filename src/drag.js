// Keep the initiating pointer in control until it ends or loses capture.
export function bindDrag(canvas, onStart, onDelta) {
  let activeId = null;
  let lastX = 0;
  canvas.addEventListener('pointerdown', (e) => {
    if (activeId !== null || e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    activeId = e.pointerId;
    lastX = e.clientX;
    onStart();
  });
  canvas.addEventListener('pointermove', (e) => {
    if (e.pointerId !== activeId) return;
    const dx = e.clientX - lastX;
    lastX = e.clientX;
    onDelta(dx);
  });
  const end = (e) => {
    if (e.pointerId === activeId) activeId = null;
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);
  canvas.addEventListener('lostpointercapture', end);
}
