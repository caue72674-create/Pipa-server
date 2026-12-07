/*
 * Servidor online do Pipa Combate 3D (mod)
 * Fala o protocolo socket.io 1.x direto em cima de WebSocket (so precisa do pacote "ws").
 *
 * Rodar: npm install && npm start (porta = variavel PORT, padrao 3000)
 */

var http = require('http');
var WebSocketServer = require('ws').Server;

var PORT = process.env.PORT || 3000;
var MAX_POR_SALA = 10; // o mesmo valor "u" que o jogo usa p/ mostrar "Lotado"
// salas 1 a 5 = mapa FAVELA | salas 6 a 10 = mapa PRAIA (o jogo mostra so as salas do mapa escolhido)
var NOMES_SALAS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'];

// ---------------------------------------------------------------- estado

var salas = {}; // salas[nome] = { users: { name: user } }
NOMES_SALAS.forEach(function (n) { salas[n] = { users: {} }; });

var sockets = {}; // name -> socket
var contador = 0;

function rand(a, b) { return Math.round(a + Math.random() * (b - a)); }

function placarDe(sala) {
    var p = {};
    for (var n in salas[sala].users) { var u = salas[sala].users[n]; p[n] = [u.cortou, u.voou, u.xepou]; }
    return p;
}

function totalConectados() { return Object.keys(sockets).length; }

// ---------------------------------------------------------------- socket.io 1.x minimo

function enviarEvento(sock, nome, args) {
    if (sock.ws.readyState !== 1) return;
    sock.ws.send('42' + JSON.stringify([nome].concat(args || [])));
}

function paraSala(sala, nome, args, exceto) {
    if (!salas[sala]) return;
    for (var n in salas[sala].users) {
        if (n === exceto) continue;
        if (sockets[n]) enviarEvento(sockets[n], nome, args);
    }
}

function novoSocket(ws) {
    var name = 'p' + (++contador) + Math.floor(Math.random() * 90 + 10);
    var sock = { ws: ws, name: name, sala: undefined, user: undefined };
    sockets[name] = sock;

    var sid = Math.random().toString(36).slice(2) + Date.now().toString(36);
    ws.send('0' + JSON.stringify({ sid: sid, upgrades: [], pingInterval: 25000, pingTimeout: 60000 }));
    ws.send('40'); // conectou no namespace "/"
    enviarEvento(sock, 'conectado1', [false]); // false = servidor nao esta lotado

    var ping = setInterval(function () { if (ws.readyState === 1) ws.send('2'); }, 25000);

    ws.on('message', function (data) {
        data = String(data);
        if (data === '2') { ws.send('3'); return; } // ping do cliente
        if (data === '3') return; // pong
        if (data.charAt(0) !== '4') return; // so mensagens
        var m = /^(\d)(\d*)(\[[\s\S]*)$/.exec(data.slice(1));
        if (!m || m[1] !== '2') return; // so EVENT
        var arr;
        try { arr = JSON.parse(m[3]); } catch (e) { return; }
        try { tratar(sock, String(arr[0]), arr.slice(1)); } catch (e) { console.log('erro evento', arr[0], e.message); }
    });

    function fechar() {
        clearInterval(ping);
        sairDaSala(sock, true);
        delete sockets[name];
    }
    ws.on('close', fechar);
    ws.on('error', fechar);
}

// ---------------------------------------------------------------- jogo

function sairDaSala(sock, desconectou) {
    var sala = sock.sala, u = sock.user;
    if (!sala || !salas[sala] || !u) { sock.user = undefined; return; }
    delete salas[sala].users[sock.name];
    limparGrudesDe(sala, sock.name);
    sock.user = undefined;
    var p = placarDe(sala);
    paraSala(sala, 'saiu', [sock.name, p]);
    if (!desconectou) enviarEvento(sock, 'saiu', [sock.name, p]); // quem saiu volta pro menu
    console.log('[sala ' + sala + '] saiu ' + (u.nick || sock.name) + ' (' + Object.keys(salas[sala].users).length + ' na sala)');
}

function mapaSalas() {
    var o = {};
    NOMES_SALAS.forEach(function (n) { o[n] = { t: Object.keys(salas[n].users).length }; });
    return o;
}

// ---- grude de linhas / rabiola (online) ----

var GRUDE_TTL_MS = 9000; // um par de pipas nao pode ter 2 grudes ao mesmo tempo (passou isso, libera)

function chaveGrude(a, b) { return [String(a), String(b)].sort().join('|'); }

function limparGrudePar(sala, a, b) { if (salas[sala] && salas[sala].grudes) delete salas[sala].grudes[chaveGrude(a, b)]; }

function limparGrudesDe(sala, nome) {
    var g = salas[sala] && salas[sala].grudes;
    if (!g) return;
    for (var k in g) if (g[k].a === nome || g[k].b === nome) delete g[k];
}

// NOVO: true se "nome" e o juiz (auth) de algum grude que ainda esta valido nessa sala.
// Serve p/ o caso da 3a linha entrando no grude: o juiz pode mandar um corte entre 2 outras pipas.
function ehJuizDeGrude(sala, nome) {
    var g = salas[sala] && salas[sala].grudes;
    if (!g) return false;
    var agora = Date.now();
    for (var k in g) if (g[k].auth === nome && agora - g[k].t < GRUDE_TTL_MS) return true;
    return false;
}

function num(v) { v = Math.round(Number(v)); return isFinite(v) ? v : 0; }

function limpar(s) { return String(s == null ? '' : s).replace(/</g, '&lt;').replace(/>/g, '&gt;').slice(0, 40); }

function tratar(sock, ev, a) {
    var sala = sock.sala, u = sock.user, obj = a[0];

    switch (ev) {

        case 'getSalas':
            enviarEvento(sock, 'salas', [mapaSalas(), sock.name, sock.sala, totalConectados()]);
            break;

        case 'addSala':
            if (salas[obj]) sock.sala = String(obj);
            break;

        case 'adduser': {
            if (!obj || !salas[obj.sala]) return;
            var s = String(obj.sala);
            sock.sala = s;
            if (Object.keys(salas[s].users).length >= MAX_POR_SALA) { enviarEvento(sock, 'salalotada', [mapaSalas(), s]); return; }
            sairDaSala(sock, true); // evita duplicar se mandar 2x
            var novo = {
                name: sock.name, i: obj.i, nick: limpar(obj.nick) || sock.name, line: obj.line, img: obj.img,
                x: rand(-550, 550), y: 0, z: rand(200, 430),
                pipa: [], cortou: 0, voou: 0, xepou: 0
            };
            salas[s].users[sock.name] = novo;
            sock.user = novo;
            var lista = {};
            for (var n in salas[s].users) lista[n] = pub(salas[s].users[n]);
            var p = placarDe(s);
            enviarEvento(sock, 'game', [lista, p]);
            paraSala(s, 'addPerso', [pub(novo), p], sock.name);
            console.log('[sala ' + s + '] entrou ' + novo.nick + ' (' + Object.keys(salas[s].users).length + ' na sala)');
            break;
        }

        case 'desconectar':
            sairDaSala(sock, false);
            break;

        case '1': // puxar / disbicar / descarregar
            if (!u) return;
            paraSala(sala, '1', [obj], sock.name);
            break;

        case '2': // andar / pular
            if (!u || !obj) return;
            if (obj.length === 5) {
                if (obj[1] === 'pular') { u.x = obj[2]; u.y = obj[3]; u.z = obj[4]; }
                else { u.x = obj[2]; u.y = obj[3]; u.z = obj[4]; }
            } else if (obj.length === 4) { u.x = obj[1]; u.y = obj[2]; u.z = obj[3]; }
            paraSala(sala, '2', [obj], sock.name);
            break;

        case 'pipa': {
            if (!u || !obj) return;
            var st = obj.s;
            if (st === 'add') {
                u.pipa = [obj.pipa, obj.linha, obj.x, obj.y, obj.z];
                u.x = obj.x; u.y = obj.y; u.z = obj.z;
                paraSala(sala, 'pipa', [obj, placarDe(sala)], sock.name);
            } else if (st === 'rem') {
                u.pipa = [];
                paraSala(sala, 'pipa', [obj, placarDe(sala)], sock.name);
            } else if (st === 'xepou') {
                u.xepou++;
                obj.n = sock.name;
                paraSala(sala, 'pipa', [obj, placarDe(sala)]);
            } else { // pegou, aparou, fatiou -> todos (inclusive quem mandou)
                obj.n = (st === 'fatiou') ? obj.n : sock.name;
                paraSala(sala, 'pipa', [obj, placarDe(sala)]);
            }
            break;
        }

        case 'voou': {
            if (!u || !obj) return;
            var vencedor = salas[sala].users[obj.cortou], perdedor = salas[sala].users[obj.voou];
            if (!vencedor || !perdedor) return;

            // NOVO: so aceita o aviso de corte de quem esta envolvido (cortou ou voou)
            // ou do juiz de um grude em andamento (3a linha). Qualquer outro e recusado,
            // senao um jogador mexendo no jogo poderia mandar "fulano cortou sicrano" sozinho.
            if (sock.name !== String(obj.cortou) && sock.name !== String(obj.voou) && !ehJuizDeGrude(sala, sock.name)) {
                console.log('[sala ' + sala + '] voou RECUSADO: ' + (u.nick || sock.name) + ' avisou corte de ' + obj.cortou + ' em ' + obj.voou);
                return;
            }

            var agora = Date.now();
            if (perdedor.voouEm && agora - perdedor.voouEm < 1500) return; // ja contou esse corte
            perdedor.voouEm = agora;
            limparGrudePar(sala, obj.voou, obj.cortou);
            vencedor.cortou++; perdedor.voou++;
            paraSala(sala, 'voou', [obj, placarDe(sala)]);
            break;
        }

        case 'bateuparede':
            if (!u || !obj) return;
            var bv = salas[sala].users[obj.voou];
            if (bv) bv.voou++;
            paraSala(sala, 'bateuparede', [obj], sock.name);
            break;

        // quem pedir primeiro vira o "juiz" da disputa (auth). Todos da sala (inclusive quem pediu) recebem 'grude'.
        case 'grudar': {
            if (!u || !obj) return;
            var ga = String(obj.a), gb = String(obj.b);
            if (ga === gb || (sock.name !== ga && sock.name !== gb)) return;
            var us = salas[sala].users;
            if (!us[ga] || !us[gb]) return;
            var sg = salas[sala].grudes || (salas[sala].grudes = {}), ck = chaveGrude(ga, gb), ag = Date.now();
            if (sg[ck] && ag - sg[ck].t < GRUDE_TTL_MS) return; // esse par ja esta grudado
            sg[ck] = { a: ga, b: gb, t: ag, auth: sock.name };
            paraSala(sala, 'grude', [{ a: ga, b: gb, x: num(obj.x), y: num(obj.y), z: num(obj.z), auth: sock.name }]);
            break;
        }

        // o juiz avisa que o grude acabou sem corte (soltou / voou longe)
        case 'grudefim':
            if (!u || !obj) return;
            limparGrudePar(sala, obj.a, obj.b);
            paraSala(sala, 'grudefim', [{ a: String(obj.a), b: String(obj.b) }], sock.name);
            break;

        // rabiola fatiada: todos cortam o mesmo pedaco
        case 'rabiola': {
            if (!u || !obj) return;
            var rk = num(obj.k);
            if (obj.s === 'fatiar' && salas[sala].users[obj.n] && rk >= 0 && rk < 1000)
                paraSala(sala, 'rabiola', [{ s: 'fatiar', n: String(obj.n), k: rk }], sock.name);
            break;
        }

        case 'setMsg':
            if (!u) return;
            paraSala(sala, 'setMsg', [limpar(u.nick) + ': ' + limpar(obj)]);
            break;
    }
}

function pub(u) {
    return { name: u.name, i: u.i, nick: u.nick, line: u.line, img: u.img, x: u.x, y: u.y, z: u.z, pipa: u.pipa };
}

// ---------------------------------------------------------------- http + websocket

var server = http.createServer(function (req, res) {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end('Pipa Combate 3D - servidor online OK\nconectados: ' + totalConectados() + '\n');
});

var wss = new WebSocketServer({ server: server, path: '/socket.io/' });
wss.on('connection', novoSocket);

server.listen(PORT, function () { console.log('Servidor Pipa Combate na porta ' + PORT); });
