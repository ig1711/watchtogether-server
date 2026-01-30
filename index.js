import { WebSocketServer } from 'ws';
import { EventEmitter } from 'node:events';
import { DiscordSnowflake } from '@sapphire/snowflake';
import { input, select } from '@inquirer/prompts';
import WebTorrent from 'webtorrent';
import process from 'node:process';

class Session extends EventEmitter {
  constructor() {
    super();
    this.playlist = new Map();
    this.playing = false;
    this.loaded = null;
  }

  add(hash, id, name) {
    this.playlist.set(hash + id, { hash, id, name });
    this.emit('add', { hash, id, name });
  }

  remove(hash, id) {
    this.playlist.delete(hash + id);
    this.emit('remove', { hash, id })
  }
}

const wtClient = new WebTorrent();

const wss = new WebSocketServer({ port: 8080 });

let clients = [];

const session = new Session();

session.on('add', video => {
  for (let cl of clients) {
    cl.sendCommand({ 'Add': video });
  }
});

session.on('remove', video => {
  for (let cl of clients) {
    cl.sendCommand({ 'Remove': video });
  }
});

wss.on('connection', function connection(ws, req) {
  console.log('conn');
  const client = new Client(req.headers['x-username'], ws);

  client.on('ServerName', () => {
    client.setServerName('dummy server');
  });

  client.on('Playlist', () => {
    client.sendCommand({ 'Playlist': [...session.playlist.values()] });
  });

  // tomorrow
  // client.on('LoadSync', () => {
  //   if (session.loaded) client.sendCommand({ 'MpvLoad': session.loaded });
  //   if (session.playing) client.sendCommand({ 'Play': null });
  // });


  client.on('ChatMessage', message => {
    console.log(message);
    for (let cl of clients) {
      cl.sendMessage(message);
    }
  });

  client.on('Paused', reason => {
    session.playing = false;

    for (let cl of clients) {
      cl.sendCommand({ 'Pause': { username: client.username, reason } });
    }
  });


  clients.push(client);

  for (let cl of clients) {
    cl.sendCommand({ 'NewUser': client.username });
  }

});

let promptOpen = false;

const pinger = () => {
  for (let cl of clients) {
    if (!promptOpen) console.log(cl.status);
    if (!cl.ping()) clients = clients.filter(c => c.id !== cl.id);
  }

  return setTimeout(pinger, 5_000);
};

pinger();

process.stdin.on('data', tListener);

async function tListener(data) {
  if (data.toString('utf-8').trim() === 't') {
    promptOpen = true;
    await addPrompt();
    promptOpen = false;
  }
}

async function addPrompt() {
  process.stdin.off('data', tListener);

  const selA = await select({
    message: 'Operation', choices: [
      {
        name: 'Add',
        value: 'add',
      },
      {
        name: 'Load',
        value: 'load',
      },
      {
        name: 'Remove',
        value: 'remove',
      },

      {
        name: 'MpvLoad',
        value: 'mpvload',
      },
      {
        name: 'Pause',
        value: 'pause',
      },
      {
        name: 'Play',
        value: 'play',
      },
    ]
  }).catch(() => console.log('cancelled'));

  switch (selA) {
    case 'add':
      await addVideo();
      break;
    case 'load':
      await loadVideo();
      break;
    case 'remove':
      await removeVideo();
      break
    case 'mpvload':
      await mpvLoad();
      break;
    case 'pause':
      await pause();
      break;
    case 'play':
      await play();
      break;
  }

  process.stdin.resume();
  process.stdin.on('data', tListener);
}

async function pause() {
  session.playing = false;

  for (let cl of clients) {
    cl.sendCommand({ 'Pause': { username: 'server', reason: null } });
  }
}

async function play() {
  session.playing = true;

  for (let cl of clients) {
    cl.sendCommand({ 'Play': null });
  }
}

async function mpvLoad() {
  const selA = await select({ message: 'Which video to load in mpv', choices: [...session.playlist.values().map(v => ({ name: v.name, value: v }))] }).catch(() => console.log('cancelled'));
  session.loaded = selA;

  for (let cl of clients) {
    cl.sendCommand({ 'MpvLoad': selA });
  }
}

async function removeVideo() {
  const selA = await select({ message: 'Which video to remove', choices: [...session.playlist.values().map(v => ({ name: v.name, value: v }))] }).catch(() => console.log('cancelled'));
  session.remove(selA.hash, selA.id);
}

async function loadVideo() {
  const selA = await select({ message: 'Which video to load', choices: [...session.playlist.values().map(v => ({ name: v.name, value: v }))] }).catch(() => console.log('cancelled'));
  for (let cl of clients) {
    cl.sendCommand({ 'Load': selA });
  }
}

async function addVideo() {
  const torrentUrl = await input({ message: 'url:' }).catch(() => console.log('cancelled'));
  if (torrentUrl === 'q') return;

  console.log('Please wait, trying to find files, may take a while');

  const torrent = await wtClient.get(torrentUrl).then(getT => {
    return getT || new Promise((resolve, reject) => {
      wtClient.add(torrentUrl, { deselect: true }, function (createT) {
        resolve(createT);
      });
      wtClient.on('error', function (err) {
        reject('ERROR: ' + err.message);
      })

    });
  }).catch(e => {
    console.log(`Error on torrent add: ${e}`);
    return null;
  });

  if (torrent) {
    const selected = await select({
      message: 'Select file', choices: [
        { name: 'Cancel', value: -1 },
        ...torrent.files.map((f, i) => ({ name: f.name, value: i })),
      ]
    }).catch(() => console.log('cancelled'));


    if (selected !== -1) {
      session.add(torrent.infoHash, selected, torrent.files[selected].name);
    }
  }
}

class Client extends EventEmitter {
  constructor(username, ws) {
    super();

    ws.on('message', wsMsg => {
      this.handleWsMsg(wsMsg);
    });

    this.ws = ws;

    this.id = DiscordSnowflake.generate().toString();
    this.username = username;
    this.isAlive = true;
    this.status = null;


    this.ws.on('pong', () => {
      this.isAlive = true;
    });

    this.on('Status', stat => {
      this.status = stat;
    });
  }

  ping() {
    if (this.isAlive === false) {
      this.ws.terminate();
      return false;
    };

    this.isAlive = false;
    this.ws.ping();
    return true;
  }

  handleWsMsg(wsMsg) {
    const data = JSON.parse(wsMsg);

    if (data['Message']) this.handleMessage(data['Message']);
    if (data['Command']) this.handleCommand(data['Command']);
  }

  handleMessage(message) {
    this.emit('ChatMessage', message);
  }

  handleCommand(command) {
    const commands = ['Add', 'Load', 'Play', 'Pause', 'Seek', 'Stop', 'ServerName', 'Playlist', 'Status', 'Paused'];

    for (let c of commands) {
      if (command[c] !== undefined) this.emit(c, command[c]);
    }
  }

  setServerName(serverName) {
    this.sendCommand({ 'ServerName': serverName });
  }

  sendCommand(command) {
    this.send({ 'Command': command });
  }

  sendMessage(message) {
    this.send({ 'Message': message });
  }

  send(data) {
    this.ws.send(JSON.stringify(data));
  }
}
