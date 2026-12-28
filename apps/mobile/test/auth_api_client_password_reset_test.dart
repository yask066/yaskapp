import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:yaskapp_mobile/src/core/config/api_config.dart';
import 'package:yaskapp_mobile/src/features/auth/auth_api_client.dart';

void main() {
  const config = ApiConfig(baseUrl: 'http://api.test');

  test('requestPasswordReset posts trimmed email and returns message',
      () async {
    late http.Request captured;
    final client = AuthApiClient(
      config: config,
      httpClient: MockClient((request) async {
        captured = request;
        return http.Response(
          jsonEncode({
            'message':
                'If an account with that email exists, we have sent password reset instructions.',
          }),
          202,
        );
      }),
    );

    final message = await client.requestPasswordReset(
      email: '  member@example.com  ',
    );

    expect(captured.method, 'POST');
    expect(captured.url.path, '/auth/password-reset/request');
    expect(jsonDecode(captured.body), {'email': 'member@example.com'});
    expect(message, contains('password reset instructions'));
  });

  test('validatePasswordResetToken and confirmPasswordReset call expected paths',
      () async {
    final paths = <String>[];
    final client = AuthApiClient(
      config: config,
      httpClient: MockClient((request) async {
        paths.add(request.url.path);
        if (request.url.path == '/auth/password-reset/validate') {
          expect(jsonDecode(request.body), {'token': 'tok-123'});
          return http.Response(jsonEncode({'valid': true}), 200);
        }
        expect(
          jsonDecode(request.body),
          {'token': 'tok-123', 'newPassword': 'NewPassword123!'},
        );
        return http.Response(
          jsonEncode({'message': 'Your password has been updated.'}),
          200,
        );
      }),
    );

    await client.validatePasswordResetToken(token: ' tok-123 ');
    final message = await client.confirmPasswordReset(
      token: ' tok-123 ',
      newPassword: 'NewPassword123!',
    );

    expect(paths, [
      '/auth/password-reset/validate',
      '/auth/password-reset/confirm',
    ]);
    expect(message, 'Your password has been updated.');
  });

  test('surfaces error code and statusCode on AuthApiException', () async {
    final client = AuthApiClient(
      config: config,
      httpClient: MockClient((_) async {
        return http.Response(
          jsonEncode({
            'error': 'password_reset_disabled',
            'message': 'Password recovery is temporarily unavailable.',
          }),
          503,
        );
      }),
    );

    expect(
      () => client.requestPasswordReset(email: 'member@example.com'),
      throwsA(
        isA<AuthApiException>()
            .having((e) => e.statusCode, 'statusCode', 503)
            .having((e) => e.code, 'code', 'password_reset_disabled')
            .having(
              (e) => e.message,
              'message',
              'Password recovery is temporarily unavailable.',
            ),
      ),
    );
  });
}
