'use strict';

const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const jwt = require('jsonwebtoken');

// Exercise real JWT signing, JWK conversion, and verification with deployment values.
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const { privateKey: untrustedKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keyId = 'test-signing-key';
const userPoolId = 'us-east-1_test';
const issuer = `https://cognito-idp.us-east-1.amazonaws.com/${userPoolId}`;
const jwks = JSON.stringify({
    keys: [{ ...publicKey.export({ format: 'jwk' }), kid: keyId }]
});
const source = readFileSync(path.join(__dirname, '../src/index.js'), 'utf8')
    .replaceAll('##USERPOOLID##', userPoolId)
    .replaceAll('##JWKS##', jwks)
    .replaceAll('##COGNITO_DOMAIN##', 'https://test.auth.us-east-1.amazoncognito.com')
    .replaceAll('##COGNITO_CLIENT_ID##', 'test-client')
    .replaceAll('##CLOUDFRONT_DOMAIN##', 'test.cloudfront.net');
const sandbox = {
    exports: {},
    require,
    console: { log() {} }
};
vm.runInNewContext(source, sandbox, { filename: 'index.js' });
const { handler } = sandbox.exports;

function signToken(payload = {}, options = {}, signingKey = privateKey) {
    return jwt.sign({ token_use: 'access', ...payload }, signingKey, {
        algorithm: 'RS256',
        keyid: keyId,
        issuer,
        expiresIn: '5m',
        ...options
    });
}

function eventFor(token, uri = '/index.html') {
    const headers = token ? {
        cookie: [{ key: 'Cookie', value: `other=value; CognitoAccessToken=${encodeURIComponent(token)}` }]
    } : {};
    return { Records: [{ cf: { request: { uri, method: 'GET', headers } } }] };
}

function assertRedirect(response) {
    assert.equal(response.status, '302');
    const location = new URL(response.headers.location[0].value);
    assert.equal(location.origin, 'https://test.auth.us-east-1.amazoncognito.com');
    assert.equal(location.pathname, '/login');
    assert.equal(location.searchParams.get('client_id'), 'test-client');
    assert.equal(location.searchParams.get('redirect_uri'), 'https://test.cloudfront.net/auth-callback.html');
    assert.match(response.headers['cache-control'][0].value, /no-store/);
}

test('allows the authentication callback without a token', async () => {
    const event = eventFor(null, '/auth-callback.html');
    assert.equal(await handler(event, {}), event.Records[0].cf.request);
});

test('allows a request with a valid Cognito access token', async () => {
    const event = eventFor(signToken());
    assert.equal(await handler(event, {}), event.Records[0].cf.request);
});

test('reads a token from multiple CloudFront cookie headers', async () => {
    const event = eventFor(signToken());
    event.Records[0].cf.request.headers.cookie.unshift({ key: 'Cookie', value: 'session=value' });
    assert.equal(await handler(event, {}), event.Records[0].cf.request);
});

test('redirects requests without a token to Cognito', async () => {
    assertRedirect(await handler(eventFor(null), {}));
});

test('redirects malformed tokens', async () => {
    assertRedirect(await handler(eventFor('invalid-token'), {}));
});

test('redirects tokens from a different issuer', async () => {
    assertRedirect(await handler(eventFor(signToken({}, { issuer: 'https://untrusted.example' })), {}));
});

test('redirects ID tokens', async () => {
    assertRedirect(await handler(eventFor(signToken({ token_use: 'id' })), {}));
});

test('redirects tokens with an unknown signing key ID', async () => {
    assertRedirect(await handler(eventFor(signToken({}, { keyid: 'unknown' })), {}));
});

test('redirects expired tokens', async () => {
    assertRedirect(await handler(eventFor(signToken({}, { expiresIn: -1 })), {}));
});

test('redirects tokens signed by an untrusted private key', async () => {
    assertRedirect(await handler(eventFor(signToken({}, {}, untrustedKey)), {}));
});
