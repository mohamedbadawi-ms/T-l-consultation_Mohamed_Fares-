// ============================================================
// app.js — Logique principale : WebRTC, capteur, FHIR
// Ce fichier est chargé par patient.html ET medecin.html
// Il gère toute la logique côté navigateur :
//   - La connexion WebRTC (vidéo/audio peer-to-peer)
//   - La signalisation via Socket.IO
//   - Le capteur simulé temps réel
//   - La génération des ressources FHIR
// ============================================================

// ---- Variables globales ----
// sessionStorage = mémoire temporaire du navigateur, effacée à la fermeture de l'onglet
// On y avait stocké l'utilisateur au moment de la connexion dans index.html
const user = JSON.parse(sessionStorage.getItem('user'));

// io() crée la connexion Socket.IO avec le serveur
// Sans argument, il se connecte automatiquement au même serveur qui a servi la page
const socket = io();

let peerConnection = null;  // L'objet RTCPeerConnection — connexion WebRTC entre les deux navigateurs
                             // null au départ car la connexion n'existe pas encore
let localStream = null;      // Le flux vidéo/audio de notre propre caméra/micro
let capteurInterval = null;  // Référence de l'intervalle du capteur — nécessaire pour l'arrêter proprement
let remoteUserId = null;     // L'ID de l'autre utilisateur — nécessaire pour savoir à qui envoyer les messages Socket.IO
let dernierCapture = {};     // Dernières valeurs du capteur — utilisées lors de la génération FHIR

// ============================================================
// CONFIGURATION ICE — Serveurs STUN et TURN
// ============================================================
// ICE (Interactive Connectivity Establishment) est le mécanisme WebRTC
// qui trouve le meilleur chemin réseau entre les deux navigateurs.
// Il essaie dans cet ordre :
//   1. Connexion locale directe (même réseau) → le plus rapide
//   2. Connexion via STUN (IP publique découverte) → si réseaux différents
//   3. Connexion via TURN (relais) → si tout le reste échoue
//
// STUN (Session Traversal Utilities for NAT) :
//   → Permet à un navigateur de connaître son adresse IP publique
//   → Nécessaire car la plupart des machines sont derrière un routeur (NAT)
//   → Ne relaye RIEN — juste une réponse à "quelle est mon IP publique ?"
//   → On utilise le serveur STUN public de Google (stun.l.google.com:19302)
//
// TURN (Traversal Using Relays around NAT) :
//   → Quand la connexion directe échoue (pare-feu strict, hôpital, université)
//   → Le TURN sert de relais : TOUT le trafic vidéo/audio passe par lui
//   → Plus lent qu'une connexion directe mais garantit le fonctionnement
//   → Notre propre serveur Coturn installé sur la VM Ubuntu
//   → Nécessite des identifiants pour éviter une utilisation non autorisée
// ============================================================
const ICE_SERVERS = {
  iceServers: [
    {
      urls: 'stun:stun.l.google.com:19302'
      // Serveur STUN public Google — gratuit, très fiable
      // Rôle : dire à notre navigateur quelle est son IP publique
    },
    {
      urls: 'turn:192.168.56.101:3478',
      // Notre propre serveur TURN sur la VM Ubuntu (IP host-only VirtualBox)
      // Logiciel : Coturn — standard open source pour les serveurs TURN
      // Port 3478 : port standard du protocole TURN/STUN
      username: 'teleconsult',   // Identifiant défini dans /etc/turnserver.conf
      credential: 'motdepasse123' // Mot de passe défini dans /etc/turnserver.conf
    }
  ]
};

// ============================================================
// INITIALISATION — Exécuté dès que la page est complètement chargée
// ============================================================
window.addEventListener('load', () => {
  // On s'identifie auprès du serveur Socket.IO avec notre userId
  // Le serveur stocke l'association userId ↔ socketId dans connectedUsers
  // C'est grâce à ça que le serveur sait où rediriger les messages
  socket.emit('register', user.id);
  console.log(`Enregistré sur Socket.IO en tant que user ${user.id}`);

  // Si on est médecin, on écoute les offres entrantes des patients
  // Le patient lui initie la connexion via startConsultation()
  if (user.role === 'medecin') {
    listenForOffer();
  }
});

// ============================================================
// PATIENT — Lance une consultation vers un médecin
// Appelé quand le patient clique sur "Consulter" dans l'annuaire
// ============================================================
async function startConsultation(medecinId) {
  remoteUserId = medecinId; // Mémorise l'ID du médecin pour la signalisation

  // --- Sécurité JWT ---
  // Étape 1 — Demande un token JWT au serveur
  // Le token contient : roomId, patientId, medecinId, expiration 10 min
  // Il est signé cryptographiquement — impossible à falsifier
  const roomRes = await fetch('/api/create-room', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ patientId: user.id, medecinId })
  });
  const roomData = await roomRes.json();

  if (!roomData.token) {
    alert('Impossible de créer la room');
    return;
  }

  // Étape 2 — Vérifie le token (usage unique)
  // Une fois vérifié, le token est marqué comme "utilisé" côté serveur
  // Il ne pourra plus jamais être réutilisé — même s'il n'est pas encore expiré
  const verifyRes = await fetch('/api/verify-room', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: roomData.token })
  });
  const verifyData = await verifyRes.json();

  if (!verifyData.valid) {
    alert('Token invalide : ' + verifyData.error);
    return;
  }

  console.log('Token JWT validé — Room ID :', verifyData.roomId);

  // Cache l'annuaire et affiche la zone de consultation
  document.getElementById('annuaire-section').style.display = 'none';
  document.getElementById('consultation-section').classList.add('active');
  setStatus('connecting', 'Connexion en cours...');

  // Étape 3 — Récupère la caméra et le micro du patient
  // getUserMedia() demande l'autorisation au navigateur
  // { video: true, audio: true } = on veut les deux flux
  try {
    localStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    // Affiche notre propre vidéo dans la balise <video id="local-video">
    document.getElementById('local-video').srcObject = localStream;
  } catch (e) {
    // L'utilisateur a refusé l'accès ou pas de caméra disponible
    setStatus('error', 'Impossible d\'accéder à la caméra/micro');
    return;
  }

  // Étape 4 — Crée la connexion WebRTC avec la configuration ICE
  createPeerConnection();
  // Ajoute chaque piste (vidéo + audio) à la connexion WebRTC
  // C'est ce qui sera envoyé au médecin
  localStream.getTracks().forEach(track => peerConnection.addTrack(track, localStream));

  // Étape 5 — Crée une offre SDP et l'envoie au médecin via Socket.IO
  // SDP (Session Description Protocol) = description des capacités du navigateur
  // (codecs supportés, résolutions, types de médias...)
  const offer = await peerConnection.createOffer();
  // setLocalDescription enregistre notre propre description
  await peerConnection.setLocalDescription(offer);
  // Envoie l'offre au médecin via le serveur Socket.IO (signalisation)
  socket.emit('offer', { to: medecinId, offer, roomId: verifyData.roomId });

  // Démarre le capteur simulé
  startCapteur();
}

// ============================================================
// MÉDECIN — Écoute une offre entrante du patient
// Cette fonction est appelée au chargement de la page médecin
// Elle attend passivement qu'un patient l'appelle
// ============================================================
function listenForOffer() {
  socket.on('offer', async ({ from, offer }) => {
    remoteUserId = from; // Mémorise l'ID du patient
    console.log('Offre reçue du patient', from);

    // Affiche la consultation, cache la salle d'attente
    document.getElementById('attente-section').style.display = 'none';
    document.getElementById('consultation-section').classList.add('active');
    setStatus('connecting', 'Patient en ligne, connexion...');

    // Récupère la caméra/micro du médecin
    try {
      localStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
      document.getElementById('local-video').srcObject = localStream;
    } catch (e) {
      setStatus('error', 'Impossible d\'accéder à la caméra/micro');
      return;
    }

    createPeerConnection();
    localStream.getTracks().forEach(track => peerConnection.addTrack(track, localStream));

    // Enregistre la description du patient (l'offre SDP reçue)
    // setRemoteDescription = "voilà ce que l'autre sait faire"
    await peerConnection.setRemoteDescription(new RTCSessionDescription(offer));

    // Crée une réponse SDP = "voilà ce que moi je sais faire"
    // WebRTC va négocier le meilleur codec commun entre les deux
    const answer = await peerConnection.createAnswer();
    await peerConnection.setLocalDescription(answer);
    // Envoie la réponse au patient via Socket.IO
    socket.emit('answer', { to: from, answer });
    console.log('Réponse SDP envoyée au patient');

    startCapteur();
  });
}

// ============================================================
// CRÉATION DE LA RTCPeerConnection
// C'est l'objet central de WebRTC. Il gère :
//   - L'échange et la négociation des SDP
//   - La collecte et l'échange des candidats ICE
//   - La réception du flux audio/vidéo distant
//   - L'état de la connexion
// ============================================================
function createPeerConnection() {
  // Crée la connexion avec notre configuration ICE (STUN + TURN)
  peerConnection = new RTCPeerConnection(ICE_SERVERS);

  // Événement déclenché quand ICE trouve une adresse réseau possible
  // Chaque "candidat ICE" est une façon d'être joint sur le réseau :
  //   - IP locale : 192.168.1.10:5000
  //   - IP publique via STUN : 82.45.12.3:5000
  //   - Adresse TURN : 192.168.56.101:3478
  peerConnection.onicecandidate = (event) => {
    if (event.candidate) {
      // Envoie le candidat à l'autre navigateur via Socket.IO
      // L'autre navigateur l'ajoutera avec addIceCandidate()
      socket.emit('ice-candidate', { to: remoteUserId, candidate: event.candidate });
      console.log('Candidat ICE envoyé');
    }
  };

  // Événement déclenché quand l'état de la connexion change
  // États possibles : new, connecting, connected, disconnected, failed, closed
  peerConnection.onconnectionstatechange = () => {
    const state = peerConnection.connectionState;
    console.log('État connexion WebRTC :', state);
    if (state === 'connected') {
      // Connexion peer-to-peer établie — la vidéo circule directement
      setStatus('connected', '✅ Connexion établie');
    } else if (state === 'failed' || state === 'disconnected') {
      setStatus('error', '❌ Connexion perdue');
    }
  };

  // Événement déclenché quand on reçoit le flux vidéo/audio distant
  // event.streams[0] contient le flux de l'autre navigateur
  peerConnection.ontrack = (event) => {
    console.log('Flux distant reçu');
    // Affiche la vidéo de l'autre utilisateur
    document.getElementById('remote-video').srcObject = event.streams[0];
  };
}

// ============================================================
// SOCKET.IO — Réception des messages de signalisation
// Ces listeners sont actifs en permanence sur les deux côtés
// ============================================================

// Réception de la réponse SDP — côté patient uniquement
// Le médecin a répondu à notre offre
socket.on('answer', async ({ answer }) => {
  // Enregistre la description du médecin
  // Maintenant les deux connaissent les capacités l'un de l'autre
  // WebRTC peut commencer la négociation ICE
  await peerConnection.setRemoteDescription(new RTCSessionDescription(answer));
  console.log('Réponse SDP reçue');
});

// Réception d'un candidat ICE envoyé par l'autre navigateur
// On l'ajoute à notre connexion pour que WebRTC puisse tester ce chemin
socket.on('ice-candidate', async ({ candidate }) => {
  try {
    await peerConnection.addIceCandidate(new RTCIceCandidate(candidate));
    console.log('Candidat ICE ajouté');
  } catch (e) {
    console.error('Erreur ajout ICE candidate', e);
  }
});

// ============================================================
// CAPTEUR SIMULÉ
// Simule un capteur médical connecté (oxymètre, thermomètre...)
// Dans un vrai système, ces données viendraient d'un capteur
// physique via Bluetooth ou USB
// Génère des valeurs pseudo-aléatoires toutes les 2 secondes
// ============================================================
function startCapteur() {
  // Valeurs de départ réalistes pour un adulte au repos
  let fc = 72;      // Fréquence cardiaque (bpm) — normale : 60-100
  let temp = 37.0;  // Température corporelle (°C) — normale : 36.5-37.5
  let spo2 = 98;    // Saturation en oxygène (%) — normale : 95-100

  // setInterval exécute la fonction toutes les 2000ms (2 secondes)
  capteurInterval = setInterval(() => {

    // Variation aléatoire réaliste :
    // Math.random() donne un nombre entre 0 et 1
    // (Math.random() - 0.5) donne un nombre entre -0.5 et +0.5
    // * 4 donne une variation entre -2 et +2 bpm
    fc = Math.round(fc + (Math.random() - 0.5) * 4);
    // Math.max/min = clamp — empêche les valeurs de sortir des limites physiologiques
    fc = Math.max(50, Math.min(130, fc));

    temp = parseFloat((temp + (Math.random() - 0.5) * 0.2).toFixed(1));
    temp = Math.max(36.0, Math.min(39.5, temp));

    spo2 = Math.round(spo2 + (Math.random() - 0.5) * 2);
    spo2 = Math.max(90, Math.min(100, spo2));

    // Sauvegarde les valeurs actuelles pour la génération FHIR
    dernierCapture = { fc, temp, spo2, timestamp: new Date().toISOString() };

    // Met à jour les valeurs affichées dans l'interface
    document.getElementById('val-fc').textContent = fc;
    document.getElementById('val-temp').textContent = temp.toFixed(1);
    document.getElementById('val-spo2').textContent = spo2;

    // Alerte visuelle si la fréquence cardiaque est anormale
    // (tachycardie > 100 bpm ou bradycardie < 60 bpm)
    const cardFC = document.getElementById('card-fc');
    if (fc > 100 || fc < 60) {
      cardFC.classList.add('alerte'); // Passe la valeur en rouge
    } else {
      cardFC.classList.remove('alerte');
    }

  }, 2000); // Toutes les 2 secondes
}

// ============================================================
// GÉNÉRATION FHIR — Conversion des données capteur en ressource Observation
// ============================================================
// HL7 FHIR R4 (Fast Healthcare Interoperability Resources) est le standard
// international pour l'échange de données médicales en JSON/XML.
//
// Une ressource "Observation" représente une mesure clinique.
//
// Standards de codification utilisés :
//   - LOINC : codes universels pour identifier la nature d'une mesure
//     (ex: 8867-4 = fréquence cardiaque, reconnu mondialement)
//   - SNOMED CT : ontologie médicale pour le contexte clinique
//     (ex: site anatomique, méthode de mesure)
//   - UCUM : unités de mesure standardisées
//     (ex: /min pour les battements par minute)
// ============================================================
function genererFHIR() {
  if (!dernierCapture.fc) {
    alert('Démarrez d\'abord une consultation pour avoir des données capteur.');
    return;
  }

  // Construction de la ressource FHIR Observation
  const observation = {
    // Type de ressource FHIR — obligatoire dans toute ressource
    resourceType: "Observation",

    // Identifiant unique de cette observation
    // Date.now() retourne le timestamp en millisecondes — garantit l'unicité
    id: `obs-${Date.now()}`,

    // Statut de l'observation
    // "final" = mesure terminée et validée (vs "preliminary" ou "amended")
    status: "final",

    // Code LOINC identifiant la nature de la mesure
    // LOINC 8867-4 = Heart rate — code universel reconnu par tous les SIH
    // Pourquoi LOINC et pas juste "fréquence cardiaque" en texte ?
    // → Un texte libre n'est pas interopérable (langue, orthographe...)
    // → Le code LOINC est non ambigu et compris par tous les logiciels médicaux
    code: {
      coding: [
        {
          system: "http://loinc.org", // URL officielle du système LOINC
          code: "8867-4",             // Code LOINC pour la fréquence cardiaque
          display: "Heart rate"       // Libellé en anglais (standard LOINC)
        }
      ],
      text: "Fréquence cardiaque"     // Libellé lisible en français
    },

    // Référence au patient concerné par cette observation
    subject: {
      reference: `Patient/${user.role === 'medecin' ? remoteUserId : user.id}`,
      display: "Patient en téléconsultation"
    },

    // Horodatage de la mesure au format ISO 8601
    effectiveDateTime: dernierCapture.timestamp,

    // Valeur principale mesurée (fréquence cardiaque)
    valueQuantity: {
      value: dernierCapture.fc,          // Valeur numérique
      unit: "beats/minute",              // Unité lisible
      system: "http://unitsofmeasure.org", // Système UCUM
      code: "/min"                       // Code UCUM pour "par minute"
    },

    // Plages de référence normales — permet l'interprétation automatique
    referenceRange: [
      {
        low: { value: 60, unit: "beats/minute" },
        high: { value: 100, unit: "beats/minute" },
        text: "Fréquence cardiaque normale au repos"
      }
    ],

    // Site anatomique de la mesure — codé avec SNOMED CT
    // SNOMED CT = ontologie médicale pour le contexte clinique
    // 368209003 = "Right arm structure" (bras droit)
    bodySite: {
      coding: [
        {
          system: "http://snomed.info/sct",
          code: "368209003",
          display: "Right arm structure"
        }
      ]
    },

    // Méthode de mesure — codée avec SNOMED CT
    // 37931006 = "Auscultation"
    method: {
      coding: [
        {
          system: "http://snomed.info/sct",
          code: "37931006",
          display: "Auscultation"
        }
      ]
    },

    // Composants supplémentaires — autres mesures liées
    // Permet de regrouper plusieurs mesures dans une seule Observation
    component: [
      {
        // SpO2 — Saturation en oxygène
        // LOINC 59408-5 = Oxygen saturation by Pulse oximetry
        code: {
          coding: [
            {
              system: "http://loinc.org",
              code: "59408-5",
              display: "Oxygen saturation in Arterial blood by Pulse oximetry"
            }
          ]
        },
        valueQuantity: {
          value: dernierCapture.spo2,
          unit: "%",
          system: "http://unitsofmeasure.org",
          code: "%"
        }
      },
      {
        // Température corporelle
        // LOINC 8310-5 = Body temperature
        code: {
          coding: [
            {
              system: "http://loinc.org",
              code: "8310-5",
              display: "Body temperature"
            }
          ]
        },
        valueQuantity: {
          value: dernierCapture.temp,
          unit: "°C",
          system: "http://unitsofmeasure.org",
          code: "Cel" // Code UCUM pour Celsius
        }
      }
    ]
  };

  // Affiche le JSON formaté dans l'interface
  // JSON.stringify(obj, null, 2) = formatage avec indentation de 2 espaces
  const section = document.getElementById('fhir-section');
  section.style.display = 'block';
  document.getElementById('fhir-output').textContent = JSON.stringify(observation, null, 2);

  // Fait défiler la page vers la section FHIR
  section.scrollIntoView({ behavior: 'smooth' });
}

// ============================================================
// FIN DE CONSULTATION
// Appelé quand l'utilisateur clique sur "Terminer"
// Nettoie toutes les ressources ouvertes
// ============================================================
function endCall() {
  // Arrête l'intervalle du capteur pour éviter les fuites mémoire
  if (capteurInterval) clearInterval(capteurInterval);

  // Ferme proprement la connexion WebRTC
  // Libère les ressources réseau et arrête l'échange de données
  if (peerConnection) {
    peerConnection.close();
    peerConnection = null;
  }

  // Arrête les pistes caméra et micro
  // Sans ça, le voyant de la caméra resterait allumé
  if (localStream) {
    localStream.getTracks().forEach(track => track.stop());
    localStream = null;
  }

  // Génère automatiquement le FHIR si des données capteur existent
  if (dernierCapture.fc) genererFHIR();

  setStatus('error', 'Consultation terminée');
}

// ============================================================
// UTILITAIRE — Met à jour la barre de statut en haut de la consultation
// type : 'connecting' (jaune) | 'connected' (vert) | 'error' (rouge)
// message : texte à afficher
// ============================================================
function setStatus(type, message) {
  const bar = document.getElementById('status-bar');
  if (!bar) return; // Sécurité si l'élément n'existe pas
  bar.className = `status-bar ${type}`; // Change la couleur via CSS
  document.getElementById('status-text').textContent = message;
}