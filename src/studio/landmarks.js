// Display exactly the snapped coordinates used to build the mesh, never
// draw on the input canvas. Purple = articulated, orange = distal tip.
export function showLandmarks(canvas, guide) {
  const g = canvas.getContext('2d');
  g.setTransform(canvas.width / 1000, 0, 0, canvas.height / 1000, 0, 0);
  g.clearRect(0, 0, 1000, 1000);
  const purple = '#6844ed',
    white = '#ffffff';
  function dot([x, y], r, c) {
    g.beginPath();
    g.arc(x, y, r, 0, 2 * Math.PI);
    g.strokeStyle = white;
    g.lineWidth = 6;
    g.stroke();
    g.fillStyle = c;
    g.fill();
  }
  g.lineCap = 'round';
  g.lineJoin = 'round';
  for (const { joint, bend, tip } of guide.parts) {
    g.beginPath();
    g.moveTo(...guide.center);
    g.lineTo(...joint);
    g.strokeStyle = '#ffffffde';
    g.lineWidth = 5;
    g.setLineDash([11, 12]);
    g.stroke();
    g.setLineDash([]);
    g.beginPath();
    g.moveTo(...joint);
    g.lineTo(...bend);
    g.lineTo(...tip);
    g.lineWidth = 18;
    g.strokeStyle = white;
    g.stroke();
    g.lineWidth = 8;
    g.strokeStyle = purple;
    g.stroke();
    dot(joint, 15, purple);
    dot(bend, 12, purple);
    dot(tip, 10, '#ffb32f');
  }
  dot(guide.center, 16, purple);
  dot(guide.center, 5, white);
}
