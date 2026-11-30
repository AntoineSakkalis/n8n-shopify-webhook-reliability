# n8n-shopify-webhook-reliability

**Preuve technique : webhook Shopify → n8n + PostgreSQL → API idempotente.**

Dépôt vérifiable (données 100 % synthétiques, aucun secret réel, aucune donnée client, zéro dépendance npm) qui montre comment recevoir un webhook Shopify `orders/paid` **sans doublon de commande ni perte silencieuse**, y compris quand l'API cible tombe, répond en erreur, ou écrit la commande puis coupe la connexion.

## Deux choses distinctes dans ce dépôt

| | **Stack réelle** | **Prototype de référence** |
|---|---|---|
| Quoi | n8n 2.49.9 + PostgreSQL 16 + API cible simulée, via Docker Compose | Serveur HTTP Node.js qui applique les mêmes règles |
| Code | [`workflows/`](workflows), [`sql/`](sql), [`docker-compose.yml`](docker-compose.yml) | [`server/webhook-gateway.mjs`](server/webhook-gateway.mjs) |
| État | Tables PostgreSQL | Un fichier JSON sur disque |
| Réponse au webhook | `200` après persistance, **avant** la livraison | Après la tentative de livraison |
| Lancer les tests | `npm run test:docker` (Docker requis) | `npm test` (Node ≥ 20, sans Docker) |
| Job CI | `n8n-docker-e2e` | `node-prototype-tests` (Linux et Windows, Node 20 et 24) |

**`npm test` n'exécute pas n8n.** Il teste le prototype, valide statiquement les deux workflows et exécute leurs nœuds Code hors de n8n. Seul le job `n8n-docker-e2e` prouve la stack n8n + PostgreSQL : vérifiez dans l'onglet *Actions* qu'il est vert sur le commit que vous lisez.

## Ce qui est couvert, et rien d'autre

- **Source :** webhook Shopify, topic `orders/paid`, une boutique, devises à deux décimales (EUR, USD, GBP, CHF, CAD).
- **Cible :** une API HTTP qui déduplique sur l'en-tête `Idempotency-Key`. Ici, c'est un **simulateur** ([`server/mock-erp.mjs`](server/mock-erp.mjs)), pas un ERP du marché.
- **Persistance :** PostgreSQL.

Aucun autre connecteur n'est implémenté ni testé dans ce dépôt.

## Comment ça marche

### Workflow 01 — réception ([JSON](workflows/01-shopify-order-sync-hardened.json))

1. **HMAC-SHA256 sur les octets bruts** (`rawBody`), par le nœud Crypto natif, secret dans un credential n8n. Signature absente ou invalide, octets bruts absents, ou envoi multipart : `401`. Aucun repli sur le JSON re-sérialisé, ni `require`, ni `$env`.
2. **Normalisation** depuis les octets vérifiés : identifiant, montant (`"249.90"` → `24990` centimes, sans flottant), devise, topic, `X-Shopify-Event-Id` (à défaut `X-Shopify-Webhook-Id`). Payload signé mais invalide : `400`.
3. **Persistance** en une requête : `ON CONFLICT (event_id) DO NOTHING`, plus l'unicité métier `(topic, external_order_id)`. La livraison naît avec un bail de 2 minutes.
4. **`200` immédiat**, avant tout appel à l'API cible.
5. **Livraison** : 3 tentatives au plus (attente 1 s puis 2 s), uniquement sur `429`, `5xx` ou erreur réseau. Issue finale : `delivered` ou `pending_dlq`. Les `400`, `409` et `422` ne sont jamais retentés.

### Workflow 02 — rejeu contrôlé de la DLQ ([JSON](workflows/02-dlq-controlled-replay.json))

Déclenchement manuel, ou `POST /webhook/dlq-replay` protégé par un jeton (`X-Replay-Token`).

1. Récupère les livraisons orphelines (n8n arrêté entre le `200` et la livraison).
2. Écarte en `discarded` les lignes qui ont épuisé `max_attempts` (5 par défaut).
3. Réserve un lot de 10 lignes en une seule requête : `FOR UPDATE SKIP LOCKED` + `UPDATE … lease_token, attempts + 1 … RETURNING`. Les baux expirés redeviennent disponibles.
4. Livre et **finalise ligne par ligne** (`WHERE id = $1 AND lease_token = $2`) : une ligne en échec ne bloque pas les autres.

Schéma commenté : [`sql/001_webhook_dlq.sql`](sql/001_webhook_dlq.sql).

## Lancer le prototype (Node ≥ 20)

```bash
npm test
npm run validate:workflows
```

Pour le manipuler à la main, dans deux terminaux :

```bash
npm run start:erp
npm run start:gateway
```

## Lancer la stack réelle (Docker)

```bash
docker compose up -d
npm run test:docker
docker compose down -v
```

Le service `n8n-bootstrap` crée les credentials, importe les deux workflows et les publie, puis n8n démarre avec les webhooks actifs. L'éditeur est sur <http://localhost:5678>. Les tests Docker **vident les tables de preuve** de la base locale avant de commencer.

### Scénarios vérifiés contre le vrai n8n ([`tests/e2e-n8n-docker.test.mjs`](tests/e2e-n8n-docker.test.mjs))

| Scénario | Résultat exigé |
|---|---|
| HMAC absent, invalide, autre secret, corps altéré, JSON re-sérialisé, multipart | `401`, rien en base, aucun appel |
| Payload signé mais invalide | `400` avec le motif, rien en base |
| 4 livraisons concurrentes (même événement et même commande) | 1 écriture, 1 appel |
| `503`, `429` ou `500`, puis `201` | 2 appels, aucune ligne DLQ |
| `400`, `409`, `422` | 1 appel, ligne DLQ non rejouable |
| API cible qui ne répond pas | `200` quand même ; médiane < 500 ms et maximum < 5 s sur 5 envois |
| Écriture réussie, puis connexion coupée | 2 appels, 1 écriture |
| `503` persistant, puis redémarrage de n8n, PostgreSQL et l'API | Ligne DLQ intacte, rejouée une seule fois |
| Rejeux concurrents (2 et 3 en parallèle) | 1 écriture et 1 appel de rejeu par commande |
| Une ligne du lot échoue (API, puis PostgreSQL) | Les autres lignes sont finalisées |
| `max_attempts` atteint | `discarded`, plus jamais rejouée |
| n8n tué entre le `200` et la livraison | Livraison récupérée, 1 écriture |
| Rapprochement final | Montant exact par commande, états SQL cohérents |

## Limites connues

- **L'idempotence de bout en bout dépend de l'API cible.** Le cas « écriture réussie, réponse perdue » n'est couvert que si elle accepte une `Idempotency-Key`, ou une contrainte d'unicité équivalente. À vérifier avant tout chiffrage.
- **Le rejeu n'est pas planifié par défaut.** Le nœud de planification du workflow 02 est livré désactivé. En production il faut l'activer : c'est aussi lui qui récupère les livraisons orphelines.
- **Le HMAC de Shopify couvre le corps, pas les en-têtes.** Rejouer un corps signé avec un autre `X-Shopify-Event-Id` est neutralisé par l'unicité `(topic, external_order_id)`.
- **Un `400` est un échec pour Shopify**, qui réessaiera puis pourra supprimer l'abonnement. Un payload signé mais invalide doit donc déclencher une alerte : aucune n'est incluse.
- **Un JSON mal formé est refusé par n8n avant le workflow** (`422`), sans vérification de signature.
- **La comparaison des signatures** dans n8n parcourt tous les caractères, en JavaScript : c'est une atténuation, pas une garantie matérielle de temps constant.
- **Un seul processus n8n est testé** : ni mode queue, ni multi-main, ni test de charge.
- **Une ligne `discarded` ou non rejouable exige une action humaine** (corriger la cause, puis remettre `retryable` à `TRUE`).
- **Données personnelles :** PostgreSQL ne stocke pas le corps du webhook. n8n ne conserve pas les exécutions réussies du workflow 01, mais garde celles en erreur, qui contiennent le corps reçu.
- **Les secrets de `docker-compose.yml` sont synthétiques** et réservés au poste local et à la CI.

## Réutiliser les workflows dans un autre n8n

Ils sont écrits pour n8n 2.49.9. À l'import, créez trois credentials (PostgreSQL, *Crypto* pour le secret HMAC, *Header Auth* nommé `X-Replay-Token`), exécutez `sql/001_webhook_dlq.sql`, et remplacez l'URL `http://mock-erp:4101/erp/orders` dans les deux nœuds HTTP.

## Licence

[MIT](LICENSE)
