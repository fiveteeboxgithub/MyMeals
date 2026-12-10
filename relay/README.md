# Relais d'import des recettes

Petit service à installer une fois sur un compte Cloudflare (gratuit). Il permet à MyMeals d'importer une recette
directement depuis l'adresse d'une page (Marmiton, 750g, Cuisine AZ…) : le navigateur n'a pas le droit de lire
lui-même une page d'un autre site, le relais le fait pour lui et ne renvoie que les données de la recette.

Le relais :

- n'accepte que les sites de recettes de sa liste (`SITES` dans `worker.js`) ;
- ne répond qu'à l'application (`https://fiveteeboxgithub.github.io`, et `localhost` pour le développement) ;
- ne garde rien : il lit la page, en extrait les blocs de données structurées et les renvoie.

## Installation depuis le site de Cloudflare (sans rien installer)

1. Connecte-toi sur <https://dash.cloudflare.com>.
2. Dans le menu de gauche : **Compute (Workers)** → **Workers & Pages**, puis **Create** → **Create Worker**
   (modèle « Hello World »).
3. Nomme-le `mymeals-relais`, puis **Deploy**.
4. Clique sur **Edit code**, efface tout le contenu du fichier `worker.js` affiché, colle à la place tout le contenu
   du fichier [`worker.js`](worker.js) de ce dossier, puis **Deploy**.
5. Copie l'adresse du Worker, de la forme `https://mymeals-relais.<ton-sous-domaine>.workers.dev`.
6. Dans MyMeals : **Réglages → Recettes**, colle l'adresse puis touche **Tester le relais**. Le message
   « ✓ Le relais répond » confirme que tout va bien. L'adresse est partagée avec les autres utilisateurs de l'agenda.

## Installation en ligne de commande (variante)

```bash
cd relay
npx wrangler login
npx wrangler deploy
```

## Réglages facultatifs

Dans Cloudflare, Worker → **Settings → Variables and Secrets** :

- `EXTRA_SITES` : sites de recettes à accepter en plus, séparés par des virgules (`exemple.fr,autre-site.com`) ;
- `ALLOWED_ORIGINS` : adresses de l'application si elle est publiée ailleurs, séparées par des virgules.

## Mise à jour

Quand `worker.js` change dans le dépôt, refaire l'étape 4 (coller le nouveau contenu, puis **Deploy**). La lecture
des recettes elle-même se fait dans l'application : la plupart des améliorations ne demandent pas de toucher au
relais.

## Limites

Certains sites refusent les visites qui viennent de serveurs : l'application l'indique alors (« Ce site refuse le
relais ») et le copier-coller reste possible. Les pages sans données structurées de recette ne peuvent pas être
importées non plus.
