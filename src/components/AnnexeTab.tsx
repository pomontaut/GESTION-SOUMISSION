export default function AnnexeTab() {
  return (
    <div className="card prose max-w-none">
      <h3 className="font-semibold text-slate-800 text-lg mb-3">Méthode de détection des lots</h3>

      <h4 className="font-semibold text-slate-700 mt-4">1. Repérage des surlignages</h4>
      <p className="text-sm text-slate-600">
        Les PDF de soumission (générés par les logiciels de type CAN) contiennent les zones à sourcer sous forme
        d'<strong>annotations de surlignage natives du PDF</strong> (et non de simples aplats de couleur dessinés
        sur la page). L'outil lit directement ces annotations — leur couleur exacte (RGB) et leur position — ce
        qui rend la détection fiable et déterministe, sans reconnaissance d'image.
      </p>
      <ul className="text-sm text-slate-600 list-disc pl-5">
        <li><strong>Jaune</strong> (R et G élevés, B faible, ex. 255/255/0) → Demande de prix fourniture uniquement</li>
        <li><strong>Toute autre couleur</strong> (ex. orange 255/173/91) → Demande de prix fourniture et pose</li>
      </ul>

      <h4 className="font-semibold text-slate-700 mt-4">2. Trois niveaux de hiérarchie CAN</h4>
      <p className="text-sm text-slate-600">
        Chaque page répète un bandeau « CAN Construction : &lt;code&gt; &lt;titre&gt; » — un changement de code
        entre deux pages marque un nouveau <strong>chapitre CAN</strong>. À l'intérieur d'un chapitre, deux niveaux
        de titres se distinguent :
      </p>
      <ul className="text-sm text-slate-600 list-disc pl-5">
        <li>
          <strong>Chapitre</strong> : un titre en colonne de gauche suivi d'un filet en pointillé (ex. « 440
          Incorporés, bandes d'appui »).
        </li>
        <li>
          <strong>Sous-chapitre</strong> : un titre sans filet, qui introduit directement des articles chiffrés
          (ex. « 442 Matériau isolant dans coffrages de dalles » → « .001 ... »).
        </li>
      </ul>

      <h4 className="font-semibold text-slate-700 mt-4">3. Règles de constitution des lots</h4>
      <ul className="text-sm text-slate-600 list-disc pl-5">
        <li>
          Si le surlignage porte sur un <strong>article précis</strong>, il est rattaché au sous-chapitre (et au
          chapitre) actifs à cet endroit du document.
        </li>
        <li>
          Si plusieurs articles surlignés appartiennent au <strong>même sous-chapitre</strong> — même sur des
          pages différentes — ils sont automatiquement <strong>regroupés en un seul lot</strong>. Un sous-chapitre
          différent, ou une couleur différente (fourniture vs fourniture et pose), donne un lot distinct.
        </li>
        <li>
          Si le surlignage porte sur le <strong>titre d'une section</strong> (chapitre, sous-chapitre, ou chapitre
          CAN entier) sans article précis dessous, l'outil considère que <strong>tout le contenu de cette
          section</strong> doit être consulté, et étend le lot jusqu'à la section suivante de même niveau (ou la
          fin du chapitre).
        </li>
      </ul>
      <p className="text-sm text-slate-600">
        Le titre du lot combine le chapitre et le sous-chapitre identifiés (ex. « 440 Incorporés, bandes d'appui —
        442 Matériau isolant dans coffrages de dalles »), et reste entièrement modifiable dans l'onglet 2. Vous
        pouvez aussi cocher plusieurs lots proposés puis « Fusionner » si des articles distincts doivent en fait
        être sourcés ensemble.
      </p>

      <h4 className="font-semibold text-slate-700 mt-4">5. Soumissions au format Excel (.xlsx)</h4>
      <p className="text-sm text-slate-600">
        Même convention de couleurs que pour les PDF, lue directement dans le <strong>fond des cellules</strong> :
        jaune = fourniture uniquement, tout autre fond coloré = fourniture et pose, sans fond = position non
        concernée. L'outil choisit la feuille qui contient les colonnes « N° pos. », « Désignation », « Unité » et
        « Qté… » (les autres feuilles — récapitulatif, métrés — sont ignorées) :
      </p>
      <ul className="text-sm text-slate-600 list-disc pl-5">
        <li>
          Une ligne sans unité ni quantité (ex. « 100 Terrassement ») est un titre de chapitre : les positions
          colorées d'un même chapitre et d'une même couleur forment un lot. Un titre de chapitre en jaune = tout le
          chapitre en un lot « fourniture ».
        </li>
        <li>Les quantités sont lues telles qu'enregistrées dans le fichier (résultat des formules).</li>
        <li>
          <strong>Ajouter une ligne</strong> : les lignes du fichier non colorées (ou colorées dans un autre lot) ne
          sont pas perdues. Dans l'aperçu d'un lot (🔍 ou « Prévisualiser »), « ＋ Ajouter une ligne » liste toutes les
          lignes du fichier (filtre par mots ou n° de position) ; les lignes cochées rejoignent le lot et le PDF du lot
          est régénéré. Une ligne se retire avec ✕ (un lot garde au moins une ligne). Aucune page de garde n'est
          ajoutée aux PDF d'un Excel.
        </li>
        <li>
          Un Excel n'a pas de pages : l'outil génère un PDF de soumission (une section par lot : n° de position,
          désignation, unité, quantités — jamais de prix) qui sert d'aperçu et de pièce jointe à la demande de prix.
        </li>
        <li>
          Les couleurs « de thème » Office sont considérées comme « fourniture et pose » (seul le jaune est
          distingué) ; vérifiez les lots proposés à l'onglet suivant.
        </li>
      </ul>

      <h4 className="font-semibold text-slate-700 mt-4">4. Soumissions privées sans texte ni annotation (OCR)</h4>
      <p className="text-sm text-slate-600">
        Certains PDF de soumissions privées ne contiennent ni texte sélectionnable (le devis a été « aplati » à
        l'export, chaque caractère devenant un tracé vectoriel ou un pixel d'image) ni annotation de surlignage
        native — le surlignage n'existe que comme couleur visible dans les pixels de la page. Dans ce cas, l'outil
        bascule automatiquement sur une <strong>détection par image</strong> :
      </p>
      <ul className="text-sm text-slate-600 list-disc pl-5">
        <li>Chaque page est rendue en image, puis découpée en lignes de texte par analyse de la densité d'encre.</li>
        <li>Le texte de chaque ligne est relu par reconnaissance optique de caractères (OCR).</li>
        <li>
          Sa couleur de fond est échantillonnée directement sur les pixels (même règle jaune/autre couleur qu'au
          point 1).
        </li>
        <li>
          La hiérarchie reconnue est plus simple que le format CAN : un <strong>chapitre</strong> numéroté sans
          décimale (« 4 ARMATURES ET ELEMENTS METALLIQUES ») suivi directement d'<strong>articles</strong> numérotés
          « 4.1 », « 4.2 »… Les lots sont regroupés par chapitre et couleur.
        </li>
      </ul>
      <p className="text-sm text-slate-600">
        Cette voie est plus lente (elle relit chaque page image par image) et moins précise que la lecture directe
        du texte — l'OCR peut mal lire un chiffre ou un mot isolé. Le regroupement par chapitre reste fiable ; le
        détail des articles et des titres proposés est à vérifier dans l'onglet 2.
      </p>

      <h4 className="font-semibold text-slate-700 mt-4">5. Suggestion de catégories et de fournisseurs</h4>
      <p className="text-sm text-slate-600">
        À la création de chaque lot, l'outil compare son titre à la liste des catégories de votre base fournisseurs
        et propose automatiquement les catégories les plus probables. Les fournisseurs de ces catégories sont
        ensuite suggérés dans l'onglet 2 — il ne reste qu'à cliquer sur « Ajouter » pour les retenir.
      </p>

      <h4 className="font-semibold text-slate-700 mt-4">Limites connues</h4>
      <ul className="text-sm text-slate-600 list-disc pl-5">
        <li>
          Le titre et les catégories automatiques restent des propositions — corrigez-les librement dans l'onglet 2.
        </li>
        <li>
          Un PDF sans texte ni surlignage natif passe par la détection OCR (voir point 4) : plus lente, et moins
          précise sur le détail des articles individuels.
        </li>
        <li>
          Il arrive qu'un même contenu apparaisse en double (un lot « section entière » qui recouvre un lot «
          article précis » situé dans la même section) si le document contient deux annotations distinctes pour la
          même zone — supprimez ou fusionnez le doublon si besoin.
        </li>
        <li>
          Une continuation d'article en haut de page (après « A reporter ») est ignorée pour éviter les faux
          positifs, sauf cas rares où elle démarre par un mot capitalisé.
        </li>
      </ul>
    </div>
  )
}
