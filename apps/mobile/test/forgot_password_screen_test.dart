import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:yaskapp_mobile/src/core/config/api_config.dart';
import 'package:yaskapp_mobile/src/features/auth/auth_api_client.dart';
import 'package:yaskapp_mobile/src/features/auth/forgot_password_screen.dart';

void main() {
  testWidgets('validates email, submits request, and displays resend cooldown',
      (tester) async {
    var requestCount = 0;
    final client = AuthApiClient(
      config: const ApiConfig(baseUrl: 'http://api.test'),
      httpClient: MockClient((request) async {
        requestCount += 1;
        expect(request.url.path, '/auth/password-reset/request');
        expect(jsonDecode(request.body), {'email': 'member@example.com'});
        return http.Response(
          jsonEncode({
            'message':
                'If an account with that email exists, we have sent password reset instructions.',
          }),
          202,
        );
      }),
    );

    await tester.pumpWidget(
      MaterialApp(
        home: ForgotPasswordScreen(authApiClient: client),
      ),
    );
    await tester.pumpAndSettle();

    // Rejects invalid email before calling API.
    await tester.enterText(find.byType(TextFormField), 'not-an-email');
    await tester.tap(find.text('SEND RESET LINK'));
    await tester.pump();
    expect(find.text('Enter a valid email address'), findsOneWidget);
    expect(requestCount, 0);

    // Submits valid email.
    await tester.enterText(find.byType(TextFormField), 'member@example.com');
    await tester.tap(find.text('SEND RESET LINK'));
    await tester.pumpAndSettle();

    expect(requestCount, 1);
    expect(find.text('CHECK YOUR EMAIL'), findsOneWidget);
    expect(
      find.text(
        'If an account with that email exists, we have sent password reset instructions.',
      ),
      findsOneWidget,
    );
    expect(find.textContaining('Resend email in '), findsOneWidget);
    final resendButton = tester.widget<FilledButton>(find.byType(FilledButton));
    expect(resendButton.onPressed, isNull);
  });

  testWidgets('displays API error when password reset is unavailable',
      (tester) async {
    final client = AuthApiClient(
      config: const ApiConfig(baseUrl: 'http://api.test'),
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

    await tester.pumpWidget(
      MaterialApp(
        home: ForgotPasswordScreen(
          authApiClient: client,
          initialEmail: 'member@example.com',
        ),
      ),
    );
    await tester.pumpAndSettle();

    await tester.tap(find.text('SEND RESET LINK'));
    await tester.pumpAndSettle();

    expect(
      find.text('Password recovery is temporarily unavailable.'),
      findsOneWidget,
    );
  });
}
