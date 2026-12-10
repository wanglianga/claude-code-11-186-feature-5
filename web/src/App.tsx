import { useRoute, parseRoute } from './lib/router';
import { ToastHost } from './components/kit';
import TouchApp from './touch/TouchApp';
import StaffApp from './staff/StaffApp';
import PhoneVoiceApp from './phone/PhoneVoiceApp';

export default function App() {
  const route = useRoute();
  const { path } = parseRoute(route);
  return (
    <>
      {path === '/staff' ? <StaffApp /> : path === '/phone' ? <PhoneVoiceApp /> : <TouchApp routePath={path} />}
      <ToastHost />
    </>
  );
}
