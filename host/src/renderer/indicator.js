const viewer = new URLSearchParams(location.search).get('viewer') || 'Someone';
document.getElementById('text').textContent = viewer;
document.getElementById('end').addEventListener('click', () => window.shackle.action('endSession'));
