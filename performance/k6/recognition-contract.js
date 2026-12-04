// Shared schema/release/policy checks used by baseline and extended k6 runs.
export function contractValidator(release, policy, endpoint = 'recognize', allowFixtures = false) {
  const targets = release.target_class_ids;
  function number(x) {
    return typeof x === 'number' && Number.isFinite(x);
  }
  function header(response, name) {
    const key = Object.keys(response.headers).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? response.headers[key] : null;
  }
  function food(c, image) {
    return Boolean(
      c &&
        Number.isInteger(c.class_id) &&
        c.class_id >= 0 &&
        c.class_id < 92 &&
        typeof c.label === 'string' &&
        c.label.length > 0 &&
        number(c.confidence) &&
        c.confidence >= release.candidate_floor &&
        c.confidence <= 1 &&
        Array.isArray(c.bbox_xyxy) &&
        c.bbox_xyxy.length === 4 &&
        c.bbox_xyxy.every(number) &&
        c.bbox_xyxy[0] >= 0 &&
        c.bbox_xyxy[1] >= 0 &&
        c.bbox_xyxy[2] > c.bbox_xyxy[0] &&
        c.bbox_xyxy[3] > c.bbox_xyxy[1] &&
        c.bbox_xyxy[2] <= image.width + 0.01 &&
        c.bbox_xyxy[3] <= image.height + 0.01,
    );
  }
  function sameFood(a, b) {
    return Boolean(
      a &&
        b &&
        a.class_id === b.class_id &&
        a.label === b.label &&
        a.confidence === b.confidence &&
        Array.isArray(a.bbox_xyxy) &&
        a.bbox_xyxy.length === 4 &&
        a.bbox_xyxy.every((v, i) => v === b.bbox_xyxy[i]),
    );
  }
  function outcome(x, data) {
    if (!x || !['P0', 'P1', 'P2'].includes(x.policy)) return false;
    if (x.status === 'no_detection')
      return x.reason === 'no_candidate' && data.candidate === null && x.suggestion === null;
    if (!food(data.candidate, data.image)) return false;
    if (x.status === 'accepted')
      return (
        x.reason === 'accepted' &&
        targets.includes(data.candidate.class_id) &&
        (x.policy === 'P0' || data.candidate.confidence >= release.confidence_threshold) &&
        sameFood(x.suggestion, data.candidate)
      );
    if (x.status !== 'uncertain' || x.suggestion !== null) return false;
    if (x.reason === 'outside_catalogue') return !targets.includes(data.candidate.class_id);
    if (x.reason === 'below_threshold')
      return (
        x.policy !== 'P0' &&
        targets.includes(data.candidate.class_id) &&
        data.candidate.confidence < release.confidence_threshold
      );
    return (
      x.policy === 'P2' &&
      targets.includes(data.candidate.class_id) &&
      data.candidate.confidence >= release.confidence_threshold &&
      ['no_bright_candidate', 'view_label_disagreement', 'view_box_disagreement'].includes(x.reason)
    );
  }
  function validate(response, body, requestId) {
    const d = body && body.data;
    if (!allowFixtures && header(response, 'X-HealthPal-Fixture')) return false;
    if (
      !(
        response.status === 200 &&
        body &&
        body.statusCode === 200 &&
        d &&
        d.schema_version === '1.0' &&
        d.request_id === requestId &&
        header(response, 'X-Request-ID') === requestId &&
        d.model_version === release.model_version &&
        d.model_sha256 === release.model_sha256 &&
        d.policy_version === release.policy_version &&
        d.catalogue_version === release.catalogue_version &&
        d.user_confirmation_required === true &&
        d.original_inference_passes === 1 &&
        d.image &&
        Number.isInteger(d.image.width) &&
        Number.isInteger(d.image.height) &&
        d.image.width > 0 &&
        d.image.height > 0 &&
        d.image.coordinate_space === 'decoded_exif_oriented_image' &&
        (d.candidate === null || food(d.candidate, d.image)) &&
        number(d.processing_ms) &&
        d.processing_ms >= 0
      )
    )
      return false;
    const passesP1 =
      d.candidate !== null &&
      targets.includes(d.candidate.class_id) &&
      d.candidate.confidence >= release.confidence_threshold;
    const expectedBright = (endpoint === 'compare' || policy === 'P2') && passesP1 ? 1 : 0;
    if (d.brightened_inference_passes !== expectedBright) return false;
    if (endpoint === 'recognize') return d.policy === policy && outcome(d, d);
    return (
      Array.isArray(d.results) &&
      d.results.length === 3 &&
      ['P0', 'P1', 'P2'].every((p) => d.results.filter((x) => x.policy === p).length === 1) &&
      d.results.every((x) => outcome(x, d))
    );
  }
  return validate;
}
