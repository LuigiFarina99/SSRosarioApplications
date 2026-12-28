const express = require('express');
const http = require('http');
const socketIo = require('socket.io');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const server = http.createServer(app);
const io = socketIo(server);

const PORT = 3000;
const FILE_DB = path.join(__dirname, 'ordini.json');

// Memoria temporanea del server
let ordiniInPreparazione = [];
let ordiniPronti = [];
let prossimoIdOrdine = 1;

// Calcola il prossimo id libero in base agli ordini gia' esistenti (dopo il caricamento da file)
function calcolaProssimoIdOrdine() {
    const idEsistenti = [...ordiniInPreparazione, ...ordiniPronti].map(o => o.id);
    return idEsistenti.length > 0 ? Math.max(...idEsistenti) + 1 : 1;
}

// Funzione per salvare lo stato corrente su file JSON (Anti-Crash)
function salvaSuFile() {
    const dati = {
        inPreparazione: ordiniInPreparazione,
        consegnati: ordiniPronti
    };
    fs.writeFileSync(FILE_DB, JSON.stringify(dati, null, 2), 'utf8');
}

// Funzione per caricare i dati al riavvio del server
function caricaDaFile() {
    if (fs.existsSync(FILE_DB)) {
        try {
            const contenuto = fs.readFileSync(FILE_DB, 'utf8');
            const dati = JSON.parse(contenuto);
            ordiniInPreparazione = dati.inPreparazione || [];
            ordiniPronti = dati.consegnati || dati.pronti || []; // "pronti" = nome usato nei file salvati prima del cambio
            console.log(`[DATABASE] Caricati con successo ${ordiniInPreparazione.length} ordini in preparazione e ${ordiniPronti.length} consegnati.`);
        } catch (e) {
            console.log("[DATABASE] Errore nel caricamento del file di backup, avvio vuoto.", e);
        }
    }
}

// --- ACCESSO CON PASSWORD (verificata dal server) ---
// La password NON sta nel codice: si legge da password-sagra.txt (ignorato da git)
// oppure dalla variabile d'ambiente SAGRA_PASSWORD.
const FILE_PASSWORD = path.join(__dirname, 'password-sagra.txt');
let PASSWORD = process.env.SAGRA_PASSWORD || '';
if (!PASSWORD && fs.existsSync(FILE_PASSWORD)) {
    PASSWORD = fs.readFileSync(FILE_PASSWORD, 'utf8').trim();
}
if (!PASSWORD) {
    console.error(`\n[ERRORE] Password mancante. Crea il file ${FILE_PASSWORD} con dentro la password (oppure avvia con avvia-sagra.bat, che la chiede).\n`);
    process.exit(1);
}

const NOME_COOKIE = 'sagra_sessione';
const DURATA_SESSIONE_SEC = 24 * 60 * 60; // 24 ore

// Il lasciapassare è "numero casuale.firma": la firma dipende dalla password, quindi
// resta valido anche se il server si riavvia, e cambiando password tutti devono rientrare.
function firma(testo) {
    return crypto.createHmac('sha256', PASSWORD).update(testo).digest('hex');
}
function creaLasciapassare() {
    const casuale = crypto.randomBytes(24).toString('hex');
    return `${casuale}.${firma(casuale)}`;
}
function lasciapassareValido(valore) {
    if (typeof valore !== 'string') return false;
    const [casuale, firmaRicevuta] = valore.split('.');
    if (!casuale || !firmaRicevuta) return false;
    const attesa = Buffer.from(firma(casuale));
    const ricevuta = Buffer.from(firmaRicevuta);
    return attesa.length === ricevuta.length && crypto.timingSafeEqual(attesa, ricevuta);
}
function passwordCorretta(tentativo) {
    // Confronto a tempo costante (sugli hash, così le lunghezze coincidono sempre)
    const a = crypto.createHash('sha256').update(String(tentativo || '')).digest();
    const b = crypto.createHash('sha256').update(PASSWORD).digest();
    return crypto.timingSafeEqual(a, b);
}
function leggiCookie(header, nome) {
    for (const parte of (header || '').split(';')) {
        const [k, ...v] = parte.trim().split('=');
        if (k === nome) return decodeURIComponent(v.join('='));
    }
    return null;
}
function autenticato(req) {
    return lasciapassareValido(leggiCookie(req.headers.cookie, NOME_COOKIE));
}

// Limite ai tentativi sbagliati: 5 errori in 10 minuti bloccano quel dispositivo per 10 minuti.
// Dietro al tunnel Cloudflare l'indirizzo reale arriva nell'header cf-connecting-ip.
const tentativiFalliti = new Map();
const FINESTRA_MS = 10 * 60 * 1000;
const MAX_ERRORI = 5;
function chiaveClient(req) {
    return req.headers['cf-connecting-ip'] || req.socket.remoteAddress || 'sconosciuto';
}

app.use(express.json());

app.post('/login', (req, res) => {
    const chiave = chiaveClient(req);
    const adesso = Date.now();
    const stato = tentativiFalliti.get(chiave);
    if (stato && adesso - stato.inizio > FINESTRA_MS) tentativiFalliti.delete(chiave);
    const corrente = tentativiFalliti.get(chiave);
    if (corrente && corrente.errori >= MAX_ERRORI) {
        return res.status(429).json({ errore: 'Troppi tentativi sbagliati. Riprova tra qualche minuto.' });
    }

    if (!passwordCorretta(req.body && req.body.password)) {
        if (corrente) corrente.errori++;
        else tentativiFalliti.set(chiave, { errori: 1, inizio: adesso });
        return res.status(401).json({ errore: 'Password errata.' });
    }

    tentativiFalliti.delete(chiave);
    const sicuro = req.headers['x-forwarded-proto'] === 'https' || req.secure;
    res.setHeader('Set-Cookie',
        `${NOME_COOKIE}=${creaLasciapassare()}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${DURATA_SESSIONE_SEC}${sicuro ? '; Secure' : ''}`);
    res.json({ ok: true });
});

// File visibili anche senza accesso: solo la pagina di login e la grafica che usa
const PERCORSI_PUBBLICI = new Set(['/login.html', '/tema-festa.css', '/logo-ac.png', '/favicon.ico']);

// Tutto il resto (pagine e operazioni sugli ordini) richiede l'accesso
app.use((req, res, next) => {
    if (PERCORSI_PUBBLICI.has(req.path) || autenticato(req)) return next();
    if (req.method === 'GET') {
        return res.redirect(`/login.html?dest=${encodeURIComponent(req.originalUrl)}`);
    }
    res.status(401).json({ errore: 'Accesso richiesto' });
});

// Anche gli aggiornamenti in tempo reale (Socket.io) richiedono l'accesso
io.use((socket, next) => {
    if (autenticato(socket.request)) return next();
    next(new Error('Accesso richiesto'));
});

// Inizializzazione server
app.use(express.static(path.join(__dirname, 'public')));
caricaDaFile();
prossimoIdOrdine = calcolaProssimoIdOrdine();

// --- ROTTE API ---

// 1. Ricezione nuovo ordine dalla Cassa
app.post('/nuovo-ordine', (req, res) => {
    const nuovoOrdine = {
        id: prossimoIdOrdine++, // Generato dal server: garantisce id sempre univoci
        prodotti: req.body.prodotti,
        panini: req.body.panini || "",
        brace: req.body.brace || "",
        caciocavallo: req.body.caciocavallo || "",
        bevande: req.body.bevande || "",
        dolci: req.body.dolci || "",
        totaleEuro: req.body.totaleEuro,
        data: req.body.data,
        repartiPronti: [] // Inizialmente nessun reparto ha completato la sua parte
    };

    ordiniInPreparazione.push(nuovoOrdine);

    // Notifica i monitor dei reparti e il tabellone consegne
    io.emit('ordine-ricevuto', nuovoOrdine);

    salvaSuFile();
    res.json({ id: nuovoOrdine.id });
});

// 2. Gestione "Pronto" del singolo reparto (LA TUA ROTTA CORRETTA)
app.post('/ordine-pronto', (req, res) => {
    const { id, reparto } = req.body;
    
    let ordine = ordiniInPreparazione.find(o => o.id === parseInt(id));
    
    if (ordine) {
        if (!ordine.repartiPronti) {
            ordine.repartiPronti = [];
        }
        
        if (!ordine.repartiPronti.includes(reparto)) {
            ordine.repartiPronti.push(reparto);
        }
        
        // Dice alla cucina di nascondere l'ordine solo per quel reparto
        io.emit('rimuovi-ordine-schermo', { id: id, reparto: reparto });
        
        // Controlla quali reparti hanno effettivamente del cibo/bevande in questo ordine
        let repartiDaCompletare = [];
        if (ordine.panini && ordine.panini.trim() !== "") repartiDaCompletare.push('panini');
        if (ordine.brace && ordine.brace.trim() !== "") repartiDaCompletare.push('brace');
        if (ordine.caciocavallo && ordine.caciocavallo.trim() !== "") repartiDaCompletare.push('caciocavallo');
        if (ordine.bevande && ordine.bevande.trim() !== "") repartiDaCompletare.push('bevande');
        if (ordine.dolci && ordine.dolci.trim() !== "") repartiDaCompletare.push('dolci');
        
        // Passa a pronti solo se TUTTI i reparti coinvolti hanno cliccato "PRONTO"
        let tuttiPronti = repartiDaCompletare.every(rep => ordine.repartiPronti.includes(rep));
        
        if (tuttiPronti) {
            ordiniInPreparazione = ordiniInPreparazione.filter(o => o.id !== parseInt(id));
            ordiniPronti.push(ordine);

            // Sposta l'ordine a destra sul tabellone delle consegne
            io.emit('ordine-completato', id);
        }

        // Salva sempre, anche se e' pronto solo un reparto: altrimenti un riavvio
        // del server nel mezzo perderebbe il progresso parziale gia' segnalato
        salvaSuFile();
    }
    res.sendStatus(200);
});

// 3. Archiviazione dell'ordine (quando il cliente ritira il vassoio)
app.post('/ordine-archiviato', (req, res) => {
    const id = parseInt(req.body.id);
    // Rimuoviamo l'ordine dalla lista dei pronti visibili, ma lo lasciamo salvato nel file per l'incasso
    ordiniPronti = ordiniPronti.filter(o => o.id !== id);
    salvaSuFile();
    res.sendStatus(200);
});


// --- CONNESSIONI SOCKET.IO (Sincronizzazione Real-Time) ---
io.on('connection', (socket) => {
    // Sincronizza i monitor della cucina quando si collegano o aggiornano (F5)
    socket.emit('carica-ordini-attivi', ordiniInPreparazione);
    
    // Sincronizza il tabellone consegne (consegna.html) e ricalcola l'incasso della serata
    socket.emit('sincronizza-consegna', {
        inPreparazione: ordiniInPreparazione,
        pronti: ordiniPronti
    });
});

// Avvio effettivo del Server
server.listen(PORT, () => {
    console.log(`\n==================================================`);
    console.log(`🚀 SERVIZIO SAGRA ATTIVO SULLA PORTA ${PORT}`);
    console.log(`💻 Cassa principale: http://localhost:${PORT}/cassa.html`);
    console.log(`📺 Tabellone Consegne: http://localhost:${PORT}/consegna.html`);
    console.log(`📱 Monitor Reparti Cucina: http://localhost:${PORT}/cucina.html`);
    console.log(`==================================================\n`);
});
