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
// SALAS (o jogo tem a mesma tabela em infoSala(), no Main.js - se mudar aqui, mude la tambem):
//   1 a 5   = FAVELA livre          |  6 a 10  = PRAIA livre
//   11 e 12 = FAVELA 2v2            |  17 e 18 = PRAIA 2v2
//   13 e 14 = FAVELA 3v3            |  19 e 20 = PRAIA 3v3
//   23 a 27 = FAVELA 2 livre        |  28 a 33 = FAVELA 2 de time (2v2 x2, 3v3 x2, 4v4 x2)
//   34 em diante = MAPAS 360 (2 salas livres por mapa)
//   15 e 16 = FAVELA 4v4            |  21 e 22 = PRAIA 4v4
var MAPAS360 = ['delhi', 'rocinha_laje_central', 'rocinha_laje_verde', 'rocinha_porta_do_ceu', 'quissama_rampa',
    'quissama_toca_da_pipa', 'quissama_rua', 'quissama_laje_pedrinho', 'quissama_laje_junin'];
var SALAS_DEF = {};
(function () {
    var n = 1, i;
    for (i = 0; i < 5; i++) SALAS_DEF[n++] = { mapa: 'favela', time: 0 };
    for (i = 0; i < 5; i++) SALAS_DEF[n++] = { mapa: 'praia', time: 0 };
    ['favela', 'praia'].forEach(function (mapa) {
        [2, 3, 4].forEach(function (t) {
            SALAS_DEF[n++] = { mapa: mapa, time: t };
            SALAS_DEF[n++] = { mapa: mapa, time: t };
        });
    });
    // FAVELA 2: salas 23 a 27 livres e 28 a 33 de time (MESMA tabela do infoSala() do Main.js)
    for (i = 0; i < 5; i++) SALAS_DEF[n++] = { mapa: 'favela2', time: 0 };
    [2, 3, 4].forEach(function (t) {
        SALAS_DEF[n++] = { mapa: 'favela2', time: t };
        SALAS_DEF[n++] = { mapa: 'favela2', time: t };
    });
    // MAPAS 360: salas 34 em diante, 2 salas livres por mapa. MESMA ORDEM da lista MAPAS360 do jogo (Functions.js)
    MAPAS360.forEach(function (mapa) {
        SALAS_DEF[n++] = { mapa: mapa, time: 0 };
        SALAS_DEF[n++] = { mapa: mapa, time: 0 };
    });
})();
var NOMES_SALAS = Object.keys(SALAS_DEF);

// vagas da sala: livre = MAX_POR_SALA | time = N contra N
function salaMax(nome) { return SALAS_DEF[nome].time ? SALAS_DEF[nome].time * 2 : MAX_POR_SALA; }

// ---- SALAS PRIVADAS (com codigo) ----
// Nao aparecem em lista nenhuma: quem sabe o codigo entra, quem nao sabe nem ve que existe.
// Nome da sala = "priv-<mapa>-<codigo>" (codigo: 4 a 12 letras minusculas/numeros). Criada quando o 1o entra e apagada quando o ultimo sai.
var PRIV_RE = /^priv-([a-z0-9_]+)-([a-z0-9]{4,12})$/;
function mapaPrivValido(m) { return m === 'favela' || m === 'praia' || m === 'favela2' || MAPAS360.indexOf(m) >= 0; }
var PRIV_MAX_SALAS = 40; // limite de salas privadas ao mesmo tempo (protege a memoria do servidor)

function garantirSalaPrivada(nome) {
    if (salas[nome]) return true;
    var m = PRIV_RE.exec(nome);
    if (!m || !mapaPrivValido(m[1])) return false;
    var tot = 0;
    for (var k in SALAS_DEF) if (SALAS_DEF[k].privada) tot++;
    if (tot >= PRIV_MAX_SALAS) return false;
    SALAS_DEF[nome] = { mapa: m[1], time: 0, privada: true };
    salas[nome] = { users: {} };
    return true;
}

function removerSalaPrivadaSeVazia(nome) {
    if (!SALAS_DEF[nome] || !SALAS_DEF[nome].privada || !salas[nome]) return;
    if (Object.keys(salas[nome].users).length > 0) return;
    delete salas[nome];
    delete SALAS_DEF[nome];
    console.log('[sala privada ' + nome + '] vazia, apagada');
}

// time (1 = azul, 2 = vermelho): vai pro time com menos gente (empate: azul). Chipeiros nao entram em time.
function escolherTime(sala) {
    var us = salas[sala].users, c1 = 0, c2 = 0;
    for (var n in us) { if (us[n].bot) continue; if (us[n].team === 1) c1++; else if (us[n].team === 2) c2++; }
    return c1 <= c2 ? 1 : 2;
}
var TROCA_TIME_MS = Number(process.env.TROCA_TIME_MS) || 15000; // tempo minimo entre uma troca de time e outra (evita fugir de um corte trocando de lado)

function slotLivre(sala, team) {
    var us = salas[sala].users, usados = {};
    for (var n in us) if (us[n].team === team) usados[us[n].slot] = true;
    var i = 0; while (usados[i]) i++;
    return i;
}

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

// jogadores de verdade na sala (os chipeiros/bots nao contam)
function qtdReais(sala) {
    var c = 0, us = salas[sala].users;
    for (var n in us) if (!us[n].bot) c++;
    return c;
}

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

// ---------------------------------------------------------------- VOZ (microfone no online)
// O servidor NAO recebe audio: so repassa a "sinalizacao" do WebRTC (offer / answer / ice) entre os jogadores.
// O audio vai direto de um jogador pro outro (malha: cada um conectado com todos que estao na voz da mesma sala).
// Sala livre: todos que entraram na voz se ouvem | Sala de time (2v2, 3v3, 4v4): so o seu time.
var VOZ_MAX_SINAL = 12000; // tamanho maximo (caracteres) de uma mensagem de sinalizacao

function podeVoz(sala, a, b) {
    if (!a || !b || a === b || a.bot || b.bot || !a.voz || !b.voz) return false;
    if (SALAS_DEF[sala] && SALAS_DEF[sala].time) return a.team === b.team; // sala de time: so conversa com o proprio time
    return true;
}

// tira o jogador da voz (ele mesmo e avisado se avisarEle = true). Chamada tambem quando sai da sala / troca de time.
function vozSair(sock, avisarEle) {
    var sala = sock.sala, u = sock.user;
    if (!u || !u.voz || !salas[sala]) return;
    u.voz = false;
    var us = salas[sala].users;
    for (var n in us) if (us[n].voz && sockets[n]) enviarEvento(sockets[n], 'vozsaiu', [sock.name]);
    if (avisarEle) enviarEvento(sock, 'vozfim', []);
}

function sairDaSala(sock, desconectou) {
    var sala = sock.sala, u = sock.user;
    if (!sala || !salas[sala] || !u) { sock.user = undefined; return; }
    if (u.voz) vozSair(sock, !desconectou); // saiu da sala: sai da voz junto
    delete salas[sala].users[sock.name];
    limparGrudesDe(sala, sock.name);
    sock.user = undefined;
    var p = placarDe(sala);
    paraSala(sala, 'saiu', [sock.name, p]);
    if (!desconectou) enviarEvento(sock, 'saiu', [sock.name, p]); // quem saiu volta pro menu
    if (qtdReais(sala) === 0) limparBots(sala); // sala vazia: chipeiros vao embora
    console.log('[sala ' + sala + '] saiu ' + (u.nick || sock.name) + ' (' + Object.keys(salas[sala].users).length + ' na sala)');
    removerSalaPrivadaSeVazia(sala); // sala privada vazia some
}

function mapaSalas() {
    var o = {};
    NOMES_SALAS.forEach(function (n) { o[n] = { t: qtdReais(n), u: salaMax(n), m: SALAS_DEF[n].time }; });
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

// true se "nome" esta numa disputa de linha (grude) que ainda vale
function emGrude(sala, nome) {
    var g = salas[sala] && salas[sala].grudes;
    if (!g) return false;
    var agora = Date.now();
    for (var k in g) if ((g[k].a === nome || g[k].b === nome) && agora - g[k].t < GRUDE_TTL_MS) return true;
    return false;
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


// ---------------------------------------------------------------- CHIPEIROS (bots)
// Os chipeiros entram na sala como se fossem jogadores. Quem manda criar/tirar e o jogo
// (comando escondido /bot). Rodada 1: eles ficam na frente do campo com a pipa no alto,
// voando sozinhos (movimentos gravados do proprio jogo).

var BOT_MAX = 5;                                  // maximo de chipeiros por sala
var BOT_Z = { min: -450, max: -150 };             // "frente" do campo (os jogadores nascem la atras: z 200 a 430)
var BOT_X = [-440, -220, 0, 220, 440];            // espaco lateral entre eles
var BOT_PIPAS = [9, 10, 11, 13, 15, 16, 17, 22, 26, 27, 31, 32, 33, 34, 36, 39]; // ids da lista arrPipas do jogo
var BOT_LINHAS = 27;                              // quantidade de linhas (arrLinhas) do jogo
var BOT_RELANCAR_MS = Number(process.env.BOT_RELANCAR_MS) || 6000; // tempo p/ chipeiro soltar outra pipa depois de cortado

function numeroBot(nome) { return parseInt(String(nome).replace('bot', ''), 10) || 0; }

// Lugar do chipeiro k (1 a 5): na FRENTE do campo, espalhado na frente de onde os jogadores estao (nao do lado deles).
// Os jogadores sao vistos pela posicao que o servidor tem deles. Muda de novo toda vez que o chipeiro solta uma pipa nova.
function posicaoBot(sala, k) {
    var us = salas[sala].users, xs = [];
    for (var n in us) if (!us[n].bot && typeof us[n].x === 'number') xs.push(us[n].x);
    var centro = 0;
    if (xs.length) centro = (Math.min.apply(null, xs) + Math.max.apply(null, xs)) / 2;
    centro = Math.max(-220, Math.min(220, centro)); // mantem a faixa (600 de largura) dentro do campo
    var ini = centro - 300, passo = 600 / BOT_MAX;
    return { x: Math.round(ini + passo * (k - 0.5) + rand(-35, 35)), z: rand(BOT_Z.min, BOT_Z.max) };
}

function botsDaSala(sala) {
    var lista = [], us = salas[sala].users;
    for (var n in us) if (us[n].bot) lista.push(us[n]);
    return lista;
}

function anunciar(sala, html) { paraSala(sala, 'setMsg', [html]); }

function avisarContagem(sala) { paraSala(sala, 'botinfo', [botsDaSala(sala).length, BOT_MAX]); }

function criarBot(sala) {
    var usados = {};
    botsDaSala(sala).forEach(function (b) { usados[numeroBot(b.name)] = true; });
    var k = 0;
    for (var j = 1; j <= BOT_MAX; j++) { if (!usados[j]) { k = j; break; } }
    if (!k) return null;
    var nome = 'bot' + k;
    var lugar = posicaoBot(sala, k);
    var bot = {
        name: nome, i: 0, nick: 'Chipeiro ' + k, line: 1, img: 1,
        x: lugar.x, y: 0, z: lugar.z,
        pipa: [], cortou: 0, voou: 0, xepou: 0, bot: true
    };
    salas[sala].users[nome] = bot;
    paraSala(sala, 'addPerso', [pub(bot), placarDe(sala)]);
    anunciar(sala, '<b>' + bot.nick + '</b> apareceu na sala');
    setTimeout(function () { lancarPipaBot(sala, nome); }, 1500); // da tempo do boneco carregar em todo mundo
    console.log('[sala ' + sala + '] ' + bot.nick + ' criado');
    return bot;
}

function removerBot(sala, nome, silencioso) {
    var us = salas[sala] && salas[sala].users;
    if (!us || !us[nome] || !us[nome].bot) return;
    var nick = us[nome].nick;
    delete us[nome];
    limparGrudesDe(sala, nome);
    paraSala(sala, 'saiu', [nome, placarDe(sala)]); // o jogo ja sabe tirar quem saiu
    if (!silencioso) anunciar(sala, '<b>' + nick + '</b> saiu da sala');
    console.log('[sala ' + sala + '] ' + nick + ' removido');
}

function limparBots(sala) {
    botsDaSala(sala).forEach(function (b) { removerBot(sala, b.name, true); });
}

// manda todo mundo soltar a pipa do chipeiro (id e linha sorteados; ba/bc = qual movimento gravado e onde comecar, igual p/ todos)
function lancarPipaBot(sala, nome, mudarLugar) {
    var us = salas[sala] && salas[sala].users;
    var b = us && us[nome];
    if (!b || !b.bot) return;
    if (mudarLugar) { var lg = posicaoBot(sala, numeroBot(nome)); b.x = lg.x; b.z = lg.z; } // de olho nos jogadores: troca de lugar
    var id = BOT_PIPAS[rand(0, BOT_PIPAS.length - 1)];
    var linha = rand(0, BOT_LINHAS - 1);
    b.ba = rand(0, 2);
    b.bc = rand(0, 3000);
    b.pipa = [id, linha, b.x, b.y, b.z];
    paraSala(sala, 'pipa', [{ s: 'add', n: nome, pipa: id, linha: linha, x: b.x, y: b.y, z: b.z, ba: b.ba, bc: b.bc }, placarDe(sala)]);
}

// chipeiro foi cortado: espera a pipa cair, tira ela e solta outra
function agendarRelancamentoBot(sala, nome) {
    var us = salas[sala] && salas[sala].users;
    var b = us && us[nome];
    if (!b || !b.bot || b.relancando) return;
    b.relancando = true;
    b.pipa = [];
    setTimeout(function () {
        if (!salas[sala] || !salas[sala].users[nome]) return;
        paraSala(sala, 'pipa', [{ s: 'rem', n: nome }]);
        setTimeout(function () {
            var bb = salas[sala] && salas[sala].users[nome];
            if (!bb) return;
            bb.relancando = false;
            lancarPipaBot(sala, nome, true);
        }, 600);
    }, BOT_RELANCAR_MS);
}


function num(v) { v = Math.round(Number(v)); return isFinite(v) ? v : 0; }

function limpar(s) { return String(s == null ? '' : s).replace(/</g, '&lt;').replace(/>/g, '&gt;').slice(0, 40); }

function tratar(sock, ev, a) {
    var sala = sock.sala, u = sock.user, obj = a[0];

    switch (ev) {

        case 'getSalas':
            enviarEvento(sock, 'salas', [mapaSalas(), sock.name, sock.sala, totalConectados()]);
            break;

        case 'addSala': {
            var sn = String(obj);
            if (salas[sn]) sock.sala = sn;
            else if (PRIV_RE.test(sn.toLowerCase()) && mapaPrivValido(PRIV_RE.exec(sn.toLowerCase())[1])) sock.sala = sn.toLowerCase(); // sala privada: so e criada no adduser
            break;
        }

        case 'adduser': {
            if (!obj) return;
            var s = String(obj.sala), ehPriv = /^priv-/i.test(s);
            if (ehPriv) {
                s = s.toLowerCase();
                var tp = Date.now();
                if (sock.privTs && tp - sock.privTs < 1000) return; // evita ficar testando codigo em sequencia
                sock.privTs = tp;
                if (!PRIV_RE.test(s) || !mapaPrivValido(PRIV_RE.exec(s)[1])) return;
            } else if (!salas[s]) return;
            sairDaSala(sock, true); // sai da sala atual primeiro (evita duplicar se mandar 2x; sala privada vazia some)
            if (ehPriv && !garantirSalaPrivada(s)) { enviarEvento(sock, 'salalotada', [mapaSalas(), s]); return; } // limite de salas privadas
            sock.sala = s;
            if (qtdReais(s) >= salaMax(s)) { enviarEvento(sock, 'salalotada', [mapaSalas(), s]); return; }
            var nTime = SALAS_DEF[s].time, team = 0, slot = 0, px = rand(-550, 550);
            if (nTime) { // sala de time: cada time nasce de um lado, espalhado
                team = escolherTime(s);
                slot = slotLivre(s, team);
                var larg = 400 / nTime;
                px = Math.round(150 + slot * larg + larg / 2 + rand(-15, 15));
                if (team === 2) px = -px;
            }
            var novo = {
                name: sock.name, i: obj.i, nick: limpar(obj.nick) || sock.name, line: obj.line, img: obj.img,
                x: px, y: 0, z: rand(200, 430),
                pipa: [], cortou: 0, voou: 0, xepou: 0, team: team, slot: slot
            };
            var primeiro = (Object.keys(salas[s].users).length === 0);
            salas[s].users[sock.name] = novo;
            sock.user = novo;
            var lista = {};
            for (var n in salas[s].users) lista[n] = pub(salas[s].users[n]);
            var p = placarDe(s);
            enviarEvento(sock, 'game', [lista, p]);
            paraSala(s, 'addPerso', [pub(novo), p], sock.name);
            if (SALAS_DEF[s].privada) {
                var cod = PRIV_RE.exec(s)[2].toUpperCase();
                enviarEvento(sock, 'setMsg', [primeiro ? 'Sala privada <b>' + cod + '</b> criada. Passe o código pros amigos entrarem.' : 'Você entrou na sala privada <b>' + cod + '</b>']);
            }
            if (team) enviarEvento(sock, 'setMsg', ['Voce esta no time <b style="color:' + (team === 1 ? '#4d8bff' : '#ff4a4a') + '">' + (team === 1 ? 'AZUL' : 'VERMELHO') + '</b> (' + nTime + 'v' + nTime + '). Para mudar: /trocar ' + (team === 1 ? 'vermelho' : 'azul')]);
            console.log('[sala ' + s + '] entrou ' + novo.nick + ' (' + Object.keys(salas[s].users).length + ' na sala)');
            break;
        }

        // menu secreto /adm: o jogador avisa que esta com a linha blindada (sem senha, a pedido do dono)
        case 'adm':
            if (!u || !obj) return;
            u.blindado = !!obj.blindar;
            break;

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
            if (perdedor.blindado) return; // linha blindada: ninguem corta
            if (vencedor.team && vencedor.team === perdedor.team) return; // mesmo time: aliado nao corta aliado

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
            if (perdedor.bot) agendarRelancamentoBot(sala, perdedor.name);
            break;
        }

        case 'bateuparede':
            if (!u || !obj) return;
            var bv = salas[sala].users[obj.voou];
            // com px = puxou errado na linha solta (nao conta ponto); sem px = bateu na parede
            if (bv) { if (typeof obj.px !== 'number') bv.voou++; bv.pipa = []; }
            paraSala(sala, 'bateuparede', [obj], sock.name);
            break;

        // quem pedir primeiro vira o "juiz" da disputa (auth). Todos da sala (inclusive quem pediu) recebem 'grude'.
        case 'grudar': {
            if (!u || !obj) return;
            var ga = String(obj.a), gb = String(obj.b);
            if (ga === gb || (sock.name !== ga && sock.name !== gb)) return;
            var us = salas[sala].users;
            if (!us[ga] || !us[gb]) return;
            if (us[ga].team && us[ga].team === us[gb].team) return; // aliado nao gruda em aliado
            if (us[ga].blindado || us[gb].blindado) return; // linha blindada nao entra em grude (corta direto)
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
            // linha solta fatiada / pipa tirada do aparo: repassa pros outros
            if (obj.s === 'teco') { paraSala(sala, 'rabiola', [{ s: 'teco', n: String(obj.n), f: Number(obj.f) || 0 }], sock.name); break; }
            if (obj.s === 'tirar') { paraSala(sala, 'rabiola', [{ s: 'tirar', d: String(obj.d) }], sock.name); break; }
            var rk = num(obj.k);
            var alvoR = salas[sala].users[obj.n];
            if (alvoR && u.team && alvoR.team === u.team && sock.name !== String(obj.n)) return; // aliado nao fatia rabiola de aliado
            if (alvoR && alvoR.blindado && sock.name !== String(obj.n)) return; // linha blindada: rabiola nao fatia
            if (obj.s === 'fatiar' && alvoR && rk >= 0 && rk < 1000)
                paraSala(sala, 'rabiola', [{ s: 'fatiar', n: String(obj.n), k: rk }], sock.name);
            break;
        }

        // ---- salas de time: /trocar azul | /trocar vermelho ----
        case 'trocar': {
            if (!u) return;
            var nT = SALAS_DEF[sala].time;
            if (!nT) { enviarEvento(sock, 'timemsg', ['A troca de time só funciona nas salas de time (2v2, 3v3 e 4v4)']); return; }
            var novoT = (Number(obj) === 1) ? 1 : ((Number(obj) === 2) ? 2 : 0);
            if (!novoT) return;
            var nomeT = (novoT === 1) ? 'AZUL' : 'VERMELHO';
            if (u.team === novoT) { enviarEvento(sock, 'timemsg', ['Você já está no time ' + nomeT]); return; }
            var agT = Date.now();
            if (u.trocouEm && agT - u.trocouEm < TROCA_TIME_MS) {
                enviarEvento(sock, 'timemsg', ['Espere ' + Math.ceil((TROCA_TIME_MS - (agT - u.trocouEm)) / 1000) + 's para trocar de time de novo']);
                return;
            }
            if (emGrude(sala, sock.name)) { enviarEvento(sock, 'timemsg', ['Termine a disputa de linha antes de trocar de time']); return; }
            var qtdT = 0, usT = salas[sala].users;
            for (var kT in usT) if (!usT[kT].bot && usT[kT].team === novoT) qtdT++;
            if (qtdT >= nT) { enviarEvento(sock, 'timemsg', ['O time ' + nomeT + ' está cheio (' + qtdT + '/' + nT + ')']); return; }
            if (u.voz) vozSair(sock, true); // mudou de time: a voz era do time antigo, entra de novo pra falar com o novo
            u.team = novoT;
            u.slot = undefined;
            u.slot = slotLivre(sala, novoT);
            u.trocouEm = agT;
            paraSala(sala, 'trocouTime', [sock.name, novoT]); // todos (inclusive quem trocou) atualizam cor e placar
            anunciar(sala, '<b>' + (u.nick || sock.name) + '</b> trocou para o time <b style="color:' + (novoT === 1 ? '#4d8bff' : '#ff4a4a') + '">' + nomeT + '</b>');
            console.log('[sala ' + sala + '] ' + (u.nick || sock.name) + ' trocou para o time ' + nomeT);
            break;
        }

        // ---- chipeiros: o painel + e - do jogo ----
        case 'botget':
            if (!u || SALAS_DEF[sala].time) return; // chipeiros nao existem em sala de time
            enviarEvento(sock, 'botinfo', [botsDaSala(sala).length, BOT_MAX]);
            break;

        case 'botmais': {
            if (!u || SALAS_DEF[sala].time) return; // chipeiros nao existem em sala de time
            var tb = Date.now();
            if (sock.botTs && tb - sock.botTs < 600) return; // evita metralhar o botao
            sock.botTs = tb;
            if (botsDaSala(sala).length >= BOT_MAX) { enviarEvento(sock, 'botmax', [BOT_MAX]); return; }
            criarBot(sala);
            avisarContagem(sala);
            break;
        }

        case 'botmenos': {
            if (!u || SALAS_DEF[sala].time) return; // chipeiros nao existem em sala de time
            var tm = Date.now();
            if (sock.botTs && tm - sock.botTs < 600) return;
            sock.botTs = tm;
            var lb = botsDaSala(sala);
            if (!lb.length) { avisarContagem(sala); return; }
            lb.sort(function (a, b) { return numeroBot(b.name) - numeroBot(a.name); }); // tira o ultimo que entrou
            removerBot(sala, lb[0].name);
            avisarContagem(sala);
            break;
        }

        // ---- VOZ: microfone no online (so repassa a sinalizacao WebRTC) ----
        case 'vozentrar': {
            if (!u) return;
            var tv = Date.now();
            if (sock.vozTs && tv - sock.vozTs < 800) return; // evita ficar entrando e saindo em sequencia
            sock.vozTs = tv;
            if (u.voz) vozSair(sock, false); // ja estava: reinicia limpo
            u.voz = true;
            var listaV = [], usV = salas[sala].users;
            for (var nv in usV) {
                var ov = usV[nv];
                if (!podeVoz(sala, u, ov)) continue;
                listaV.push({ n: ov.name, nick: ov.nick });
                if (sockets[nv]) enviarEvento(sockets[nv], 'vozentrou', [{ n: u.name, nick: u.nick }]);
            }
            enviarEvento(sock, 'vozlista', [listaV]); // quem entra na voz liga (offer) pra quem ja estava
            console.log('[sala ' + sala + '] voz: ' + (u.nick || sock.name) + ' entrou (' + listaV.length + ' ja na voz)');
            break;
        }

        case 'vozsair':
            vozSair(sock, true);
            break;

        case 'vozsinal': {
            if (!u || !u.voz || !obj || !obj.d) return;
            var dv = salas[sala].users[String(obj.para)];
            if (!podeVoz(sala, u, dv) || !sockets[dv.name]) return;
            var tsv = Date.now();
            if (!sock.vozJan || tsv - sock.vozJan > 1000) { sock.vozJan = tsv; sock.vozN = 0; }
            if (++sock.vozN > 80) return; // limite de mensagens de sinalizacao por segundo
            var txtV = JSON.stringify(obj.d);
            if (txtV.length > VOZ_MAX_SINAL) return;
            enviarEvento(sockets[dv.name], 'vozsinal', [{ de: sock.name, d: obj.d }]);
            break;
        }

        case 'setMsg':
            if (!u) return;
            paraSala(sala, 'setMsg', [limpar(u.nick) + ': ' + limpar(obj)]);
            break;
    }
}

function pub(u) {
    return { name: u.name, i: u.i, nick: u.nick, line: u.line, img: u.img, x: u.x, y: u.y, z: u.z, pipa: u.pipa, ba: u.ba, bc: u.bc, t: u.team };
}

// ---------------------------------------------------------------- http + websocket

var server = http.createServer(function (req, res) {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end('Pipa Combate 3D - servidor online OK\nconectados: ' + totalConectados() + '\n');
});

var wss = new WebSocketServer({ server: server, path: '/socket.io/' });
wss.on('connection', novoSocket);

server.listen(PORT, function () { console.log('Servidor Pipa Combate na porta ' + PORT); });
