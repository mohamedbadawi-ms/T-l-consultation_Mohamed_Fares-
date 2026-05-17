// ============================================================
// server.js — Serveur principal de Badawi Consultation&Co
// Ce fichier fait tout le travail côté serveur :
//   1. Sert les fichiers HTML/CSS/JS du dossier public/
//   2. Gère les utilisateurs (inscription, connexion, persistance)
//   3. Gère la sécurité (Helmet, JWT, 2FA)
//   4. Gère la signalisation WebRTC via Socket.IO
// ============================================================

// ---- Imports des modules Node.js ----
const express = require('express');      // Framework web — gère les routes HTTP
const helmet = require('helmet');        // Sécurité HTTP — ajoute des headers de protection
const http = require('http');            // Module HTTP natif de Node.js
const { Server } = require('socket.io'); // Socket.IO — communication temps réel
const path = require('path');            // Gestion des chemins de fichiers
const fs = require('fs');               // Accès au système de fichiers (lecture/écriture)
const jwt = require('jsonwebtoken');     // JWT — tokens sécurisés pour les rooms
const crypto = require('crypto');        // Module cryptographique natif de Node.js
const speakeasy = require('speakeasy'); // TOTP — génération des codes 2FA
const QRCode = require('qrcode');       // Génération des QR codes pour Google Authenticator

// ---- Configuration JWT ----
// Clé secrète utilisée pour signer les tokens JWT
// Dans un vrai système, cette clé serait dans une variable d'environnement (.env)
const JWT_SECRET = 'badawi_consultation_secret_2024';

// Set (ensemble) qui stocke les tokens déjà utilisés
// Permet de garantir l'usage unique de chaque token de room
// Set = structure de données sans doublons, recherche instantanée
const usedTokens = new Set();

// ---- Création du serveur ----
const app = express();                   // Crée l'application Express
const server = http.createServer(app);   // Crée le serveur HTTP avec Express
const io = new Server(server);           // Attache Socket.IO au serveur HTTP

// ============================================================
// HELMET — Sécurité des headers HTTP
// Protège contre les attaques web courantes en ajoutant
// des headers de sécurité à chaque réponse du serveur
// ============================================================
app.use(helmet({
  contentSecurityPolicy: {
    // CSP (Content Security Policy) — définit quelles ressources
    // le navigateur a le droit de charger
    // Protège contre les attaques XSS (injection de scripts malveillants)
    directives: {
      defaultSrc: ["'self'"],      // Par défaut : uniquement notre propre serveur
      scriptSrc: [
        "'self'",                  // Scripts de notre serveur
        "'unsafe-inline'",         // Scripts inline (onclick=, <script>...)
        "'unsafe-eval'",           // eval() — nécessaire pour Socket.IO
        "'unsafe-hashes'"          // Hashes pour les attributs inline
      ],
      scriptSrcAttr: ["'unsafe-inline'"], // Autorise les attributs onclick= etc.
      styleSrc: ["'self'", "'unsafe-inline'"], // Styles de notre serveur + inline
      connectSrc: ["'self'", "wss:", "ws:", "https:", "http:", "*"],
      // wss: et ws: = WebSocket (nécessaire pour Socket.IO)
      // * = autorise toutes les connexions (TURN, STUN, ngrok)
      mediaSrc: ["'self'", "blob:", "*"], // Sources médias — blob: nécessaire pour WebRTC
      imgSrc: ["'self'", "data:", "blob:"], // data: pour les QR codes en base64
      workerSrc: ["'self'", "blob:"],      // Web Workers — utilisés par certains navigateurs
    }
  },
  frameguard: { action: 'deny' }, // Interdit l'intégration dans des iframes (anti-clickjacking)
  noSniff: true,                  // Interdit au navigateur de deviner le type MIME
  hidePoweredBy: true,            // Cache l'en-tête "X-Powered-By: Express"
  hsts: false,                    // Désactivé en local (HSTS force HTTPS — problème sur HTTP)
  crossOriginEmbedderPolicy: false, // Désactivé — bloquerait WebRTC
  crossOriginResourcePolicy: false, // Désactivé — bloquerait certaines ressources
}));

// Sert les fichiers statiques du dossier public/ (HTML, CSS, JS, images)
app.use(express.static(path.join(__dirname, 'public')));
// Parse le corps des requêtes POST en JSON
// Nécessaire pour lire req.body dans les routes POST
app.use(express.json());

// ============================================================
// PERSISTANCE — Stockage des utilisateurs dans un fichier JSON
// Alternative simple à une vraie base de données pour ce prototype
// Les données survivent aux redémarrages du serveur
// ============================================================

// Chemin absolu vers le fichier de stockage
const USERS_FILE = path.join(__dirname, 'users.json');

// Charge les utilisateurs depuis le fichier JSON
// Si le fichier n'existe pas (premier démarrage), crée les comptes de test
function loadUsers() {
  if (fs.existsSync(USERS_FILE)) {
    // Lit le fichier et parse le JSON
    const data = fs.readFileSync(USERS_FILE, 'utf8');
    return JSON.parse(data);
  }
  // Premier démarrage — crée les utilisateurs de test par défaut
  const defaultUsers = [
    { id: 1, nom: 'Dupont', prenom: 'Jean', email: 'patient@test.com', password: '1234', role: 'patient' },
    { id: 2, nom: 'Martin', prenom: 'Sophie', email: 'medecin@test.com', password: '1234', role: 'medecin', specialite: 'Cardiologie' },
    { id: 3, nom: 'Bernard', prenom: 'Paul', email: 'medecin2@test.com', password: '1234', role: 'medecin', specialite: 'Médecine générale' },
  ];
  saveUsers(defaultUsers);
  return defaultUsers;
}

// Sauvegarde le tableau users dans le fichier JSON
// JSON.stringify(data, null, 2) = formatage avec indentation de 2 espaces
function saveUsers(usersToSave) {
  fs.writeFileSync(USERS_FILE, JSON.stringify(usersToSave, null, 2));
}

// Charge les utilisateurs au démarrage du serveur
let users = loadUsers();

// Calcule le prochain ID disponible
// Math.max(...ids) + 1 garantit un ID unique même après des suppressions
let nextId = users.length > 0 ? Math.max(...users.map(u => u.id)) + 1 : 1;

// ============================================================
// ROUTES HTTP — API REST
// Chaque route correspond à une URL et une méthode HTTP
// GET = lecture | POST = création/action | PUT = modification | DELETE = suppression
// ============================================================

// ---- Inscription d'un nouvel utilisateur ----
// POST /api/register — appelé par register() dans index.html
app.post('/api/register', (req, res) => {
  // Destructuration — extrait les champs du corps de la requête
  const { nom, prenom, email, password, role, specialite } = req.body;

  // Vérifie si l'email est déjà utilisé
  if (users.find(u => u.email === email)) {
    // 400 Bad Request = erreur côté client (données invalides)
    return res.status(400).json({ error: 'Email déjà utilisé' });
  }

  // Crée le nouvel utilisateur avec un ID unique
  const newUser = { id: nextId++, nom, prenom, email, password, role };
  // Ajoute la spécialité uniquement pour les médecins
  if (role === 'medecin') newUser.specialite = specialite || 'Généraliste';

  users.push(newUser);
  saveUsers(users); // Sauvegarde immédiate dans users.json

  // Retourne l'utilisateur sans son mot de passe (sécurité)
  // { ...newUser, password: undefined } = copie de newUser sans le champ password
  res.json({ success: true, user: { ...newUser, password: undefined } });
});

// ---- Connexion d'un utilisateur existant ----
// POST /api/login — appelé par login() dans index.html
app.post('/api/login', (req, res) => {
  const { email, password } = req.body;

  // Cherche un utilisateur avec email ET mot de passe correspondants
  const user = users.find(u => u.email === email && u.password === password);

  if (!user) {
    // 401 Unauthorized = authentification échouée
    return res.status(401).json({ error: 'Email ou mot de passe incorrect' });
  }

  // Retourne l'utilisateur complet (avec twoFactorEnabled)
  // Le client vérifie twoFactorEnabled pour savoir si le 2FA est requis
  res.json({ success: true, user: { ...user, password: undefined } });
});

// ---- Liste des médecins pour l'annuaire patient ----
// GET /api/medecins — appelé par loadMedecins() dans patient.html
app.get('/api/medecins', (req, res) => {
  const medecins = users
    .filter(u => u.role === 'medecin') // Garde uniquement les médecins
    .map(u => ({                        // Ne retourne que les infos nécessaires
      id: u.id,
      nom: u.nom,
      prenom: u.prenom,
      specialite: u.specialite
      // Pas de mot de passe, pas de secret 2FA !
    }));
  res.json(medecins);
});

// ============================================================
// 2FA — Double authentification avec Google Authenticator
// Protocole TOTP (Time-based One-Time Password) — RFC 6238
// Le code change toutes les 30 secondes
// Basé sur : secret partagé + timestamp actuel → code à 6 chiffres
// ============================================================

// ---- Génère le secret 2FA et le QR code ----
// POST /api/2fa/setup — appelé après l'inscription
app.post('/api/2fa/setup', async (req, res) => {
  const { userId } = req.body;
  const user = users.find(u => u.id === parseInt(userId));

  if (!user) return res.status(404).json({ error: 'Utilisateur introuvable' });

  // Génère un secret aléatoire de 20 octets encodé en base32
  // Ce secret est partagé entre notre serveur et Google Authenticator
  const secret = speakeasy.generateSecret({
    name: `Badawi&Co (${user.email})`, // Nom affiché dans Google Authenticator
    length: 20                          // Longueur du secret en octets
  });

  // Sauvegarde le secret dans le profil utilisateur
  user.twoFactorSecret = secret.base32;  // Format base32 pour le stockage
  user.twoFactorEnabled = false;          // Pas encore activé — attend la vérification
  saveUsers(users);

  // Génère le QR code à partir de l'URL otpauth://
  // Format : otpauth://totp/Badawi&Co:email?secret=XXX&issuer=Badawi&Co
  // QRCode.toDataURL() retourne une image PNG encodée en base64
  const qrCodeUrl = await QRCode.toDataURL(secret.otpauth_url);

  res.json({
    secret: secret.base32, // Le secret brut (pour saisie manuelle si besoin)
    qrCode: qrCodeUrl      // L'image QR code en base64
  });
});

// ---- Active le 2FA après vérification du premier code ----
// POST /api/2fa/verify-setup — appelé quand l'utilisateur entre son premier code
app.post('/api/2fa/verify-setup', (req, res) => {
  const { userId, code } = req.body;
  const user = users.find(u => u.id === parseInt(userId));

  if (!user || !user.twoFactorSecret) {
    return res.status(404).json({ error: 'Secret 2FA non trouvé' });
  }

  // Vérifie le code TOTP avec speakeasy
  // speakeasy recalcule le code attendu à partir du secret et de l'heure actuelle
  const verified = speakeasy.totp.verify({
    secret: user.twoFactorSecret, // Le secret stocké lors du setup
    encoding: 'base32',           // Format du secret
    token: code,                  // Le code saisi par l'utilisateur
    window: 2                     // Tolérance : accepte les codes des 60 secondes précédentes/suivantes
                                  // Compense les légères différences d'horloge entre appareils
  });

  if (!verified) {
    return res.status(401).json({ error: 'Code incorrect' });
  }

  // Active définitivement le 2FA pour cet utilisateur
  user.twoFactorEnabled = true;
  saveUsers(users);

  res.json({ success: true, message: '2FA activé avec succès' });
});

// ---- Vérifie le code 2FA lors de chaque connexion ----
// POST /api/2fa/verify-login — appelé à l'étape 2 de la connexion
app.post('/api/2fa/verify-login', (req, res) => {
  const { userId, code } = req.body;
  const user = users.find(u => u.id === parseInt(userId));

  if (!user || !user.twoFactorEnabled) {
    return res.status(404).json({ error: 'Utilisateur introuvable ou 2FA non activé' });
  }

  // Même vérification TOTP qu'au setup
  // Le code est valide 30 secondes + tolérance de 2 fenêtres (window: 2)
  const verified = speakeasy.totp.verify({
    secret: user.twoFactorSecret,
    encoding: 'base32',
    token: code,
    window: 2
  });

  if (!verified) {
    return res.status(401).json({ error: 'Code 2FA incorrect' });
  }

  // Authentification complète — le client peut accéder à l'application
  res.json({ success: true });
});

// ============================================================
// JWT — Token de room à usage unique
// Sécurise l'accès aux consultations :
// seul le patient qui a demandé la consultation peut la rejoindre
// Le token expire après 10 minutes et ne peut être utilisé qu'une fois
// ============================================================

// ---- Crée un token JWT pour une nouvelle room ----
// POST /api/create-room — appelé par startConsultation() dans app.js
app.post('/api/create-room', (req, res) => {
  const { patientId, medecinId } = req.body;

  // Vérifie que les deux utilisateurs existent bien dans notre base
  const patient = users.find(u => u.id === parseInt(patientId));
  const medecin = users.find(u => u.id === parseInt(medecinId));

  if (!patient || !medecin) {
    return res.status(404).json({ error: 'Utilisateur introuvable' });
  }

  // Génère un identifiant unique pour cette room (UUID v4)
  // Format : 550e8400-e29b-41d4-a716-446655440000
  const roomId = crypto.randomUUID();

  // Crée le token JWT signé avec notre clé secrète
  // Le token contient (en clair mais non modifiable) :
  const token = jwt.sign(
    {
      roomId,               // ID unique de la room
      patientId: patient.id, // Qui appelle
      medecinId: medecin.id, // Qui est appelé
      type: 'consultation'   // Type du token
    },
    JWT_SECRET,            // Clé secrète de signature
    { expiresIn: '10m' }  // Expiration dans 10 minutes
  );

  console.log(`Room créée : ${roomId} — Patient ${patientId} → Médecin ${medecinId}`);
  res.json({ token, roomId });
});

// ---- Vérifie et consomme un token JWT de room ----
// POST /api/verify-room — appelé immédiatement après create-room
app.post('/api/verify-room', (req, res) => {
  const { token } = req.body;

  // Vérifie l'usage unique — le token a-t-il déjà été utilisé ?
  // Set.has() est instantané (O(1)) peu importe le nombre de tokens
  if (usedTokens.has(token)) {
    return res.status(401).json({ error: 'Token déjà utilisé' });
  }

  try {
    // jwt.verify() vérifie deux choses :
    //   1. La signature — le token n'a pas été falsifié
    //   2. L'expiration — le token n'a pas dépassé ses 10 minutes
    const decoded = jwt.verify(token, JWT_SECRET);

    // Marque le token comme utilisé — ne pourra plus jamais servir
    usedTokens.add(token);

    // Retourne les informations décodées du token
    res.json({ valid: true, roomId: decoded.roomId, decoded });
  } catch (e) {
    // jwt.verify() lève une exception si le token est invalide ou expiré
    res.status(401).json({ error: 'Token invalide ou expiré' });
  }
});

// ============================================================
// SOCKET.IO — Signalisation WebRTC temps réel
// Socket.IO permet une communication bidirectionnelle entre
// le serveur et les navigateurs — le serveur peut envoyer
// des messages à n'importe quel moment sans que le client demande
//
// Rôle ici : faire suivre les messages de signalisation WebRTC
// entre le patient et le médecin (offre SDP, réponse SDP, candidats ICE)
// Une fois la connexion WebRTC établie, Socket.IO ne transporte plus rien
// ============================================================

// Dictionnaire qui associe chaque userId à son socketId
// Permet de savoir à quel socket envoyer un message pour un utilisateur donné
// Format : { "1": "abc123", "2": "def456" }
const connectedUsers = {};

// Événement déclenché à chaque nouvelle connexion Socket.IO
io.on('connection', (socket) => {
  console.log('Nouvelle connexion socket :', socket.id);

  // ---- Identification de l'utilisateur ----
  // Appelé dès le chargement de patient.html ou medecin.html
  // Associe le userId au socketId pour pouvoir lui envoyer des messages
  socket.on('register', (userId) => {
    connectedUsers[userId] = socket.id;
    console.log(`Utilisateur ${userId} enregistré sur socket ${socket.id}`);
  });

  // ---- Signalisation WebRTC ----

  // Étape 1 : Le patient envoie son offre SDP au médecin
  // SDP = description des capacités du navigateur (codecs, résolutions...)
  socket.on('offer', ({ to, offer }) => {
    const targetSocket = connectedUsers[to]; // Trouve le socket du médecin
    if (targetSocket) {
      // Redirige l'offre vers le médecin avec l'ID de l'expéditeur
      io.to(targetSocket).emit('offer', { from: getUserIdBySocket(socket.id), offer });
    }
  });

  // Étape 2 : Le médecin envoie sa réponse SDP au patient
  // La réponse confirme les codecs et paramètres acceptés
  socket.on('answer', ({ to, answer }) => {
    const targetSocket = connectedUsers[to]; // Trouve le socket du patient
    if (targetSocket) {
      io.to(targetSocket).emit('answer', { answer });
    }
  });

  // Étape 3 : Échange des candidats ICE
  // Chaque candidat = une adresse réseau possible pour la connexion
  // (IP locale, IP publique via STUN, adresse TURN)
  // Les deux navigateurs s'échangent leurs candidats et ICE choisit le meilleur
  socket.on('ice-candidate', ({ to, candidate }) => {
    const targetSocket = connectedUsers[to];
    if (targetSocket) {
      io.to(targetSocket).emit('ice-candidate', { candidate });
    }
  });

  // ---- Déconnexion ----
  // Déclenché quand un utilisateur ferme son onglet ou perd la connexion
  socket.on('disconnect', () => {
    // Cherche quel userId correspond à ce socketId et le supprime
    for (const [userId, socketId] of Object.entries(connectedUsers)) {
      if (socketId === socket.id) {
        delete connectedUsers[userId];
        console.log(`Utilisateur ${userId} déconnecté`);
        break; // Sort de la boucle dès qu'on a trouvé
      }
    }
  });
});

// Fonction utilitaire — retrouve un userId à partir d'un socketId
// Utilisé pour identifier qui envoie une offre WebRTC
function getUserIdBySocket(socketId) {
  for (const [userId, sId] of Object.entries(connectedUsers)) {
    if (sId === socketId) return userId;
  }
  return null; // Retourne null si non trouvé
}

// ============================================================
// DÉMARRAGE DU SERVEUR
// ============================================================
const PORT = 3000;
server.listen(PORT, () => {
  console.log(`Serveur démarré sur http://localhost:${PORT}`);
});