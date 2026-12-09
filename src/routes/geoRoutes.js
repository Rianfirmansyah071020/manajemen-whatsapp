'use strict';

const express = require('express');
const geoController = require('../controllers/geoController');
const { authenticate, createApiRateLimiter } = require('../middlewares/authMiddleware');

const apiGeoRouter = express.Router();
const tileGeoRouter = express.Router();

const geoSearchLimiter = createApiRateLimiter({ scope: 'geo-search', maxRequests: 120 });
const geoTileLimiter = createApiRateLimiter({
  scope: 'geo-tiles',
  maxRequests: Number(process.env.GEO_TILE_RATE_LIMIT_MAX || 600),
});

apiGeoRouter.use(authenticate);
apiGeoRouter.get('/search', geoSearchLimiter, geoController.searchLocation);
apiGeoRouter.get('/reverse', geoSearchLimiter, geoController.reverseGeocode);

tileGeoRouter.use(authenticate);
tileGeoRouter.get('/:z/:x/:file', geoTileLimiter, geoController.getMapTile);

module.exports = {
  apiGeoRouter,
  tileGeoRouter,
};
