# Screening Notes

Interface en français, anglais et espagnol (boutons FR / EN / ES en haut de l'écran d'accueil).

Web app (PWA) pour dicter des notes pendant un screening, avec un timecode par commentaire.

**Ouvrir :** https://martindetorcy-sound.github.io/screening-notes/ dans Safari (iPhone) ou Chrome (Android), puis « Ajouter à l'écran d'accueil ».

**Manuel d’utilisation (FR / EN / ES) :** https://martindetorcy-sound.github.io/screening-notes/manuel/

## Pendant le screening
1. Choisir la synchro : **auto sur le pop** (saisir le TC du pop) ou **manuelle** (saisir un TC visible à l'image, puis appuyer sur SYNC quand il s'affiche). Saisir le fps du projet, puis **START SCREENING** (en haut de l'écran).
2. Le micro reste ouvert jusqu'au pop : l'app le détecte (bip 1 kHz), ou on touche l'écran au moment du pop.
3. Ensuite l'écran est noir, le TC courant reste affiché (discret), avec **−/+** pour la luminosité. **Micro en haut à gauche** (maintenir pour parler), **stop en haut à droite** (maintenir 1,5 s).
   - Mode **Voix + texte** : champ de note + 16 raccourcis (4×4, personnalisables sur l'écran d'accueil : DX, FX, BG, MX, FLY, CLIC, NOISE, +, -, TRANSITION + 6 libres) + clavier. La note prend le TC du premier caractère ou raccourci, et se valide avec Entrée (ou ✓).
   - Mode **Voix seule** : tout l'écran sert de bouton micro.
4. Appui long sur le TC : se recaler sur un nouveau pop (changement de bobine).

## Après
- **Transcrire** : Whisper sur le téléphone (rien ne sort de l'appareil ; modèle téléchargé une fois), ou OpenAI avec sa propre clé.
- **CSV** : un commentaire par ligne avec TC (séparateur `;`, s'ouvre dans Excel FR / Numbers / Sheets).
- **WAV Pro Tools** : un seul fichier pour tout le screening, à la fréquence du micro (48 kHz en général), avec le timecode de départ intégré (BWF). Dans Pro Tools : importer puis « Spot » au time stamp d'origine. Contient le pop et les commentaires à leur place, silence ailleurs.
- **Un WAV par commentaire (ZIP)** : chaque prise de parole dans son propre WAV BWF avec son TC de départ en métadonnée (plus le pop et le CSV). Dans Pro Tools : importer tous les clips, puis Spot → Original Time Stamp.
- **Audio compressé** (Autres exports) : l'enregistrement d'origine du téléphone.
- **Ajuster la synchro** : décaler tous les TC d'une ou plusieurs images.

## Limites connues
- iPhone : l'écran doit rester allumé (l'app empêche la mise en veille et reste noire). Verrouiller l'écran ou changer d'app coupe l'enregistrement.
- Les enregistrements restent dans le navigateur du téléphone : exporter après chaque screening, puis supprimer (icône poubelle dans la liste, avec la taille de chaque screening).

## Technique
Fichiers statiques, sans build. `app.js` (interface, enregistrement, exports), `tc.js` (timecode), `worklet.js` (capture audio), `whisper-worker.js` (transcription, transformers.js 4.3.2 chargé depuis jsDelivr), `sw.js` (hors ligne).

## Markers Pro Tools
Chaque téléphone a une identité (nom, code 3 lettres, couleur) réglée sur l'écran d'accueil. Le bouton **Markers Pro Tools** exporte un fichier `…_markers.txt`. Sur le Mac, l'app **Screening Markers** (voir `mac/`, page https://martindetorcy-sound.github.io/screening-notes/mac/) crée un marker par note dans la session Pro Tools ouverte, via le Pro Tools Scripting SDK d'Avid (PTSL, Pro Tools 2023.3+). Aucune installation à part : JavaScript for Automation + curl, déjà présents sur macOS.
