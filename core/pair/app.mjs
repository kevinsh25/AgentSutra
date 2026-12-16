// The pairing page script. It sends the code and a name, and on success opens the app.
const form = document.getElementById('form'), msg = document.getElementById('msg'), go = document.getElementById('go');
const say = (text, ok) => { msg.textContent = text; msg.className = ok ? 'ok' : ''; };
form.addEventListener('submit', async event => {
  event.preventDefault();
  go.disabled = true;
  say('');
  try {
    const response = await fetch('/pair/claim', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: document.getElementById('code').value, name: document.getElementById('name').value }) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'That did not work (' + response.status + ').');
    say('Paired. Opening AgentSutra…', true);
    location.replace('/#/home');
  } catch (error) {
    say(error.message);
    go.disabled = false;
  }
});
